/**
 * Store implementation on bun:sqlite (SPEC §4.6: the daemon's only durable state).
 *
 * Durability: WAL + synchronous=NORMAL. A committed transaction survives a process kill (SIGKILL);
 * on power loss the last few commits may roll back, but the file is never corrupted.
 * Every multi-row write runs in one IMMEDIATE transaction.
 */
import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  Agent,
  AuxTerminal,
  Device,
  Job,
  PermissionRequest,
  Project,
  Session,
  StateSnapshot,
  Statusline,
  Thread,
  ThreadGroup,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import { agentLimits, limitResets } from "../hooks/statusline";
import type {
  AgentFilter,
  AgentPatch,
  BranchRecord,
  Clock,
  GroupPatch,
  LaneOwner,
  PermissionFilter,
  PermissionGuard,
  PermissionPatch,
  PermissionSettle,
  PermissionSettleResult,
  ProjectPatch,
  SessionFilter,
  SessionHandoff,
  SessionPatch,
  Store,
  StoreOptions,
  TerminalPatch,
  ThreadFilter,
  ThreadPatch,
  ThreadRecordExtras,
} from "../interfaces";
import type { JobStore } from "../jobs/service";
import { latestVersion, migrate, schemaVersion } from "./migrations";
import {
  type AgentRow,
  DEFAULT_AGENT,
  type DeviceRow,
  type GroupRow,
  jsonObject,
  n,
  type PermissionRow,
  type ProjectRow,
  type SessionRow,
  type StatuslineRow,
  type TerminalRow,
  type ThreadRow,
  toAgent,
  toDevice,
  toGroup,
  toPermission,
  toProject,
  toSession,
  toSessionHandoff,
  toStatusline,
  toTerminal,
  toThread,
} from "./rows";

/** Queries beyond the Store interface (candidates to lift into src/interfaces.ts). */
export interface ThreadQueries {
  /** Same filter as listThreads, ordered `needs_input` first, then creation order. */
  listThreadsByAttention(filter?: ThreadFilter): Thread[];
  /** All forks below `threadId` (children, grandchildren, ...), breadth-first by depth then creation. */
  listDescendants(threadId: string): Thread[];
  /** Atomically inserts the thread and its first session, and makes that session active. */
  createThreadWithSession(thread: Thread, session: Session): Thread;
  /** SessionStart: atomically upserts the session and makes it the thread's activeSessionId. */
  activateSession(session: Session): Thread;
}

/** Paired devices (pairing/): the token itself is never stored, only its SHA-256. */
export interface DeviceQueries {
  insertDevice(device: Device, tokenSha256: string): Device;
  getDevice(id: string): { device: Device; tokenSha256: string } | undefined;
  listDevices(): Device[];
  touchDevice(id: string, at: number): void;
  deleteDevice(id: string): boolean;
}

export type SqliteStore = Store &
  ThreadQueries &
  DeviceQueries &
  JobStore & { readonly schemaVersion: number; readonly journalMode: string };

type Param = string | number | null;

const THREAD_PATCH_COLUMNS = {
  projectId: "project_id",
  groupId: "group_id",
  title: "title",
  status: "status",
  statusNote: "status_note",
  activeSessionId: "active_session_id",
  pendingSessionId: "pending_session_id",
  parentThreadId: "parent_thread_id",
  forkPointMessageUuid: "fork_point_message_uuid",
  forkPointMessageIndex: "fork_point_message_index",
  pinned: "pinned",
  cwd: "cwd",
  worktreePath: "worktree_path",
  branch: "branch",
  tmuxWindowId: "tmux_window_id",
  tmuxPaneId: "tmux_pane_id",
  exitCode: "exit_code",
  permissionMode: "permission_mode",
  awaitingTrust: "awaiting_trust",
  unmanaged: "unmanaged",
  tmuxWindow: "tmux_window",
  claudeRunning: "claude_running",
  openElsewhere: "open_elsewhere",
  userDetached: "user_detached",
  ownsWorktree: "owns_worktree",
  ownsBranch: "owns_branch",
  ownedBranch: "owned_branch",
  ownedBranchOrigin: "owned_branch_origin",
  lastExit: "last_exit",
  titleSource: "title_source",
  ports: "ports",
  pendingInput: "pending_input",
  icon: "icon",
  unread: "unread",
  agent: "agent",
  handoff: "handoff",
} as const satisfies Record<keyof ThreadPatch, string>;

const SESSION_PATCH_COLUMNS = {
  transcriptPath: "transcript_path",
  cwd: "cwd",
  parentSessionId: "parent_session_id",
  parentVia: "parent_via",
  parentCandidates: "parent_candidates",
  forkPointMessageUuid: "fork_point_message_uuid",
  endedAt: "ended_at",
  endReason: "end_reason",
  handoff: "handoff",
} as const satisfies Record<keyof SessionPatch, string>;

const AGENT_PATCH_COLUMNS = {
  status: "status",
  endedAt: "ended_at",
  label: "label",
  transcriptPath: "transcript_path",
  agentId: "agent_id",
  backgroundTaskId: "background_task_id",
  parentAgentId: "parent_agent_id",
  agentType: "agent_type",
  outputPath: "output_path",
  summary: "summary",
  exitCode: "exit_code",
  turnEndedAt: "turn_ended_at",
  workflow: "workflow",
  doing: "doing",
} as const satisfies Record<keyof AgentPatch, string>;

const PERMISSION_PATCH_COLUMNS = {
  status: "status",
  resolvedAt: "resolved_at",
  decidedBy: "decided_by",
  message: "message",
  toolUseId: "tool_use_id",
} as const satisfies Record<keyof PermissionPatch, string>;

/** Agent statuses that are still open (D21 interrupts them). */
const OPEN_AGENT_STATUSES = ["starting", "running"] as const;
/** Ended agents per thread in the state snapshot (the newest); older ones stay in the table. */
export const SNAPSHOT_ENDED_AGENTS = 50;
/** Of the ended agents, how many subagents: the apps open one's transcript by the id in its row. */
export const SNAPSHOT_ENDED_SUBAGENTS = 200;

/** Maps SQLite constraint failures to CcxError; rethrows anything else unchanged. */
function mapError(err: unknown, what: string): never {
  if (err instanceof SQLiteError) {
    const code = err.code ?? "";
    if (code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw new CcxError("conflict", `${what} already exists`, { cause: err });
    }
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
      throw new CcxError("not_found", `${what} references a missing row`, { cause: err });
    }
    if (code === "SQLITE_CONSTRAINT_NOTNULL" || code === "SQLITE_CONSTRAINT_CHECK") {
      throw new CcxError("bad_request", `${what}: ${err.message}`, { cause: err });
    }
  }
  throw err;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** Builds `SET a = ?, b = ?` from a patch, skipping undefined; booleans become 0/1. */
/** Not activity: a patch of only these keeps updatedAt, so lists sorted by it keep their order. */
const QUIET_THREAD_KEYS: ReadonlySet<string> = new Set<keyof ThreadPatch>([
  "unread",
  "pinned",
  "icon",
  "title",
  "titleSource",
  "ports",
  "tmuxWindowId",
  "tmuxPaneId",
  "tmuxWindow",
  "openElsewhere",
  "userDetached",
  "permissionMode",
]);

function setClause(patch: object, columns: Readonly<Record<string, string>>): { sql: string[]; params: Param[] } {
  const sql: string[] = [];
  const params: Param[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const column = columns[key];
    if (column === undefined) throw new CcxError("bad_request", `field "${key}" cannot be updated`);
    sql.push(`${column} = ?`);
    params.push(
      typeof value === "boolean"
        ? value
          ? 1
          : 0
        : value !== null && typeof value === "object"
          ? JSON.stringify(value)
          : (value as Param),
    );
  }
  return { sql, params };
}

class SqliteStoreImpl implements SqliteStore {
  private readonly db: Database;
  private readonly clock: Clock;
  readonly journalMode: string;
  /** The last unfiltered listThreads(), and the changes counted when it was read. */
  private threadList: { version: string; threads: Thread[] } | undefined;

  constructor(opts: StoreOptions) {
    this.clock = opts.clock;
    const inMemory = opts.path === ":memory:" || opts.path === "";
    if (!inMemory) mkdirSync(dirname(opts.path), { recursive: true, mode: 0o700 });
    const existed = !inMemory && existsSync(opts.path);
    this.db = new Database(opts.path, { create: true, strict: true });
    try {
      if (!inMemory && !existed) chmodSync(opts.path, 0o600);
      this.db.run("PRAGMA busy_timeout = 5000");
      this.db.run("PRAGMA foreign_keys = ON");
      const jm = this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
      this.journalMode = jm?.journal_mode ?? "unknown";
      this.db.run("PRAGMA synchronous = NORMAL");
      if (!inMemory && existed) keepCopy(this.db, opts.path);
      migrate(this.db, this.clock.now());
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  get schemaVersion(): number {
    return schemaVersion(this.db);
  }

  transaction<T>(fn: () => T): T {
    if (this.db.inTransaction) return fn();
    return this.db.transaction(fn).immediate();
  }

  close(): void {
    try {
      this.db.run("PRAGMA optimize");
    } finally {
      this.db.close();
    }
  }

  // -- projects -------------------------------------------------------------------------------

  insertProject(p: Project): Project {
    try {
      this.db
        .query("INSERT INTO projects (id, name, repo_path, kind, pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(p.id, p.name, p.repoPath, p.kind ?? "repo", p.pinned ? 1 : 0, p.createdAt);
    } catch (err) {
      mapError(err, `project ${p.id} (${p.repoPath})`);
    }
    return this.mustGetProject(p.id);
  }

  getProject(id: string): Project | undefined {
    const row = this.db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE id = ?").get(id);
    return row ? toProject(row) : undefined;
  }

  getProjectByRepoPath(repoPath: string): Project | undefined {
    const row = this.db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE repo_path = ?").get(repoPath);
    return row ? toProject(row) : undefined;
  }

  listProjects(): Project[] {
    return this.db.query<ProjectRow, []>("SELECT * FROM projects ORDER BY created_at, id").all().map(toProject);
  }

  updateProject(id: string, patch: ProjectPatch): Project {
    const { sql, params } = setClause(patch, { name: "name", pinned: "pinned", kind: "kind" });
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE projects SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `project ${id} not found`);
    }
    return this.mustGetProject(id);
  }

  deleteProject(id: string): boolean {
    return this.transaction(() => {
      const threads = this.db
        .query<{ c: number }, [string]>("SELECT count(*) AS c FROM threads WHERE project_id = ?")
        .get(id);
      if ((threads?.c ?? 0) > 0) throw new CcxError("conflict", `project ${id} still has ${threads?.c} thread(s)`);
      return this.db.query("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
    });
  }

  private mustGetProject(id: string): Project {
    const p = this.getProject(id);
    if (!p) throw new CcxError("not_found", `project ${id} not found`);
    return p;
  }

  // -- threads --------------------------------------------------------------------------------

  insertThread(t: Thread, record: ThreadRecordExtras = {}): Thread {
    return this.transaction(() => {
      this.insertThreadRow(t, record);
      return this.mustGetThread(t.id);
    });
  }

  private insertThreadRow(t: Thread, record: ThreadRecordExtras = {}): void {
    if (t.parentThreadId === t.id) throw new CcxError("bad_request", `thread ${t.id} cannot be its own parent`);
    if (!this.exists("projects", t.projectId)) throw new CcxError("not_found", `project ${t.projectId} not found`);
    if (t.parentThreadId !== undefined && !this.exists("threads", t.parentThreadId)) {
      throw new CcxError("not_found", `parent thread ${t.parentThreadId} not found`);
    }
    if (!t.cwd && !t.worktreePath) throw new CcxError("bad_request", `thread ${t.id} needs a cwd`);
    // A nested thread is in the group of its tree (the parent's); a root in the one asked for.
    const groupId =
      t.parentThreadId !== undefined ? this.threadGroupId(t.parentThreadId) : this.checkGroup(t.groupId, t.projectId);
    try {
      this.db
        .query(
          `INSERT INTO threads (id, project_id, title, kind, parent_thread_id, fork_point_message_uuid,
             worktree_path, branch, tmux_window, status, status_note, active_session_id, pinned, created_at, updated_at,
             pending_session_id, fork_point_message_index, tmux_window_id, tmux_pane_id, exit_code, permission_mode,
             awaiting_trust, unmanaged, spawned_by, cwd, claude_running, open_elsewhere, forked_from_thread_id,
             user_detached, owns_worktree, owns_branch, forked_from_session_id, title_source, last_exit,
             owned_branch, owned_branch_origin, group_id, agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.id,
          t.projectId,
          t.title,
          t.kind,
          n(t.parentThreadId),
          n(t.forkPointMessageUuid),
          // ADR 0003: '' = absent (columns stay NOT NULL from schema v1).
          t.worktreePath ?? "",
          t.branch ?? "",
          t.tmuxWindow,
          t.status,
          n(t.statusNote),
          n(t.activeSessionId),
          t.pinned ? 1 : 0,
          t.createdAt,
          t.updatedAt,
          n(t.pendingSessionId),
          n(t.forkPointMessageIndex),
          n(t.tmuxWindowId),
          n(t.tmuxPaneId),
          n(t.exitCode),
          n(t.permissionMode),
          t.awaitingTrust ? 1 : 0,
          t.unmanaged ? 1 : 0,
          n(t.spawnedBy),
          t.cwd ?? t.worktreePath ?? null,
          t.claudeRunning ? 1 : 0,
          t.openElsewhere ? JSON.stringify(t.openElsewhere) : null,
          // A fork remembers where it came from, whatever it is nested under later.
          t.forkedFromThreadId ?? (t.kind === "fork" ? (t.parentThreadId ?? null) : null),
          t.userDetached ? 1 : 0,
          t.ownsWorktree ? 1 : 0,
          t.ownsBranch ? 1 : 0,
          n(t.forkedFromSessionId),
          t.titleSource ?? "user",
          t.lastExit ? JSON.stringify(t.lastExit) : null,
          t.ownsBranch && t.branch ? t.branch : null,
          t.ownsBranch && t.branch ? (record.ownedBranchOrigin ?? null) : null,
          groupId,
          t.agent ?? DEFAULT_AGENT,
        );
    } catch (err) {
      mapError(err, `thread ${t.id}`);
    }
  }

  getBranchRecord(threadId: string): BranchRecord | undefined {
    const row = this.db
      .query<{ owned_branch: string | null; owned_branch_origin: string | null }, [string]>(
        "SELECT owned_branch, owned_branch_origin FROM threads WHERE id = ? AND owns_branch = 1",
      )
      .get(threadId);
    if (!row?.owned_branch) return undefined;
    return { branch: row.owned_branch, ...(row.owned_branch_origin ? { origin: row.owned_branch_origin } : {}) };
  }

  getThread(id: string): Thread | undefined {
    const row = this.db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ?").get(id);
    if (!row) return undefined;
    const sessions = this.db
      .query<{ id: string; has_messages: number }, [string]>(
        "SELECT id, has_messages FROM sessions WHERE thread_id = ? ORDER BY started_at, id",
      )
      .all(id);
    return toThread(
      row,
      sessions.map((r) => r.id),
      this.activeHasMessages(row, sessions),
    );
  }

  /** The thread's active session has messages (its row may belong to this thread, or not exist yet). */
  private activeHasMessages(row: ThreadRow, own: readonly { id: string; has_messages: number }[]): boolean {
    const active = row.active_session_id;
    if (!active) return false;
    const mine = own.find((s) => s.id === active);
    if (mine) return mine.has_messages !== 0;
    const other = this.db
      .query<{ has_messages: number }, [string]>("SELECT has_messages FROM sessions WHERE id = ?")
      .get(active);
    return (other?.has_messages ?? 0) !== 0;
  }

  /** jobs/service.ts JobStore: the Job JSON by id. */
  putJob(job: Job): void {
    this.db
      .query(
        "INSERT INTO jobs (id, state, json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, json = excluded.json, updated_at = excluded.updated_at",
      )
      .run(job.id, job.state, JSON.stringify(job), job.updatedAt);
  }

  getJob(id: string): Job | undefined {
    const row = this.db.query<{ json: string }, [string]>("SELECT json FROM jobs WHERE id = ?").get(id);
    return row ? (JSON.parse(row.json) as Job) : undefined;
  }

  listJobs(state?: Job["state"]): Job[] {
    const rows =
      state === undefined
        ? this.db.query<{ json: string }, []>("SELECT json FROM jobs ORDER BY updated_at, id").all()
        : this.db
            .query<{ json: string }, [string]>("SELECT json FROM jobs WHERE state = ? ORDER BY updated_at, id")
            .all(state);
    return rows.map((r) => JSON.parse(r.json) as Job);
  }

  pruneJobs(before: number): number {
    return this.db.query("DELETE FROM jobs WHERE state != 'running' AND updated_at < ?").run(before).changes;
  }

  dismissSessions(ids: readonly string[], at: number): void {
    if (ids.length === 0) return;
    this.transaction(() => {
      const q = this.db.query(
        "INSERT INTO dismissed_sessions (session_id, dismissed_at) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET dismissed_at = excluded.dismissed_at",
      );
      for (const id of ids) q.run(id, at);
    });
  }

  sessionDismissedAt(id: string): number | undefined {
    const row = this.db
      .query<{ dismissed_at: number }, [string]>("SELECT dismissed_at FROM dismissed_sessions WHERE session_id = ?")
      .get(id);
    return row?.dismissed_at;
  }

  undismissSession(id: string): void {
    this.db.query("DELETE FROM dismissed_sessions WHERE session_id = ?").run(id);
  }

  markSessionHasMessages(id: string): boolean {
    return this.db.query("UPDATE sessions SET has_messages = 1 WHERE id = ? AND has_messages = 0").run(id).changes > 0;
  }

  clearSessionHasMessages(id: string): boolean {
    return this.db.query("UPDATE sessions SET has_messages = 0 WHERE id = ? AND has_messages = 1").run(id).changes > 0;
  }

  listThreads(filter: ThreadFilter = {}): Thread[] {
    if (Object.keys(filter).length > 0) return this.selectThreads(filter, "t.created_at, t.id");
    // Every periodic job asks for all threads, about twice a second, and mostly nothing was written since. Not in a
    // transaction: what it wrote may be rolled back.
    if (this.db.inTransaction) return this.selectThreads(filter, "t.created_at, t.id");
    const version = this.version();
    if (this.threadList?.version !== version) {
      this.threadList = { version, threads: this.selectThreads(filter, "t.created_at, t.id") };
    }
    return this.threadList.threads.map((t) => ({ ...t, sessionIds: [...t.sessionIds] }));
  }

  /** Differs whenever this connection changed a row, or another one committed, since. */
  private version(): string {
    const own = this.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n;
    const others = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
    return `${own}.${others}`;
  }

  threadTitles(projectId: string): { id: string; title: string }[] {
    return this.db
      .query<{ id: string; title: string }, [string]>("SELECT id, title FROM threads WHERE project_id = ?")
      .all(projectId);
  }

  listThreadsByAttention(filter: ThreadFilter = {}): Thread[] {
    return this.selectThreads(filter, "(t.status = 'needs_input') DESC, t.created_at, t.id");
  }

  listDescendants(threadId: string): Thread[] {
    const rows = this.db
      .query<ThreadRow, [string]>(
        `WITH RECURSIVE d(id, depth) AS (
           SELECT id, 1 FROM threads WHERE parent_thread_id = ?
           UNION
           SELECT t.id, d.depth + 1 FROM threads t JOIN d ON t.parent_thread_id = d.id
         )
         SELECT t.* FROM threads t JOIN d ON d.id = t.id ORDER BY d.depth, t.created_at, t.id`,
      )
      .all(threadId);
    return this.attachSessions(rows);
  }

  private selectThreads(filter: ThreadFilter, orderBy: string): Thread[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.projectId !== undefined) {
      where.push("t.project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.parentThreadId !== undefined) {
      where.push("t.parent_thread_id = ?");
      params.push(filter.parentThreadId);
    }
    if (filter.status !== undefined) {
      if (filter.status.length === 0) return [];
      where.push(`t.status IN (${placeholders(filter.status.length)})`);
      params.push(...filter.status);
    }
    if (filter.tmuxPaneId !== undefined) {
      where.push("t.tmux_pane_id = ?");
      params.push(filter.tmuxPaneId);
    }
    if (filter.pendingSessionId !== undefined) {
      where.push("t.pending_session_id = ?");
      params.push(filter.pendingSessionId);
    }
    if (filter.unmanaged !== undefined) {
      where.push("t.unmanaged = ?");
      params.push(filter.unmanaged ? 1 : 0);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .query<ThreadRow, Param[]>(`SELECT t.* FROM threads t ${whereSql} ORDER BY ${orderBy}`)
      .all(...params);
    return this.attachSessions(rows);
  }

  /** One extra query for all sessions of `rows`, grouped in JS (avoids N+1). */
  private attachSessions(rows: ThreadRow[]): Thread[] {
    if (rows.length === 0) return [];
    const byThread = new Map<string, { id: string; has_messages: number }[]>(rows.map((r) => [r.id, []]));
    const ids = [...byThread.keys()];
    // Chunk to stay far below SQLITE_MAX_VARIABLE_NUMBER.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const sessions = this.db
        .query<{ id: string; thread_id: string; has_messages: number }, string[]>(
          `SELECT id, thread_id, has_messages FROM sessions WHERE thread_id IN (${placeholders(chunk.length)})
           ORDER BY started_at, id`,
        )
        .all(...chunk);
      for (const s of sessions) byThread.get(s.thread_id)?.push(s);
    }
    return rows.map((r) => {
      const own = byThread.get(r.id) ?? [];
      return toThread(
        r,
        own.map((s) => s.id),
        this.activeHasMessages(r, own),
      );
    });
  }

  updateThread(id: string, patch: ThreadPatch): Thread {
    if (patch.parentThreadId === id) throw new CcxError("bad_request", `thread ${id} cannot be its own parent`);
    const { sql, params } = setClause(patch, THREAD_PATCH_COLUMNS);
    // Handing over a branch (ownsBranch: true) without naming it: the branch the row has (after this patch).
    if (patch.ownsBranch === true && patch.ownedBranch === undefined) {
      sql.push(patch.branch === undefined ? "owned_branch = branch" : "owned_branch = ?");
      if (patch.branch !== undefined) params.push(patch.branch);
    }
    if (sql.length === 0) return this.mustGetThread(id);
    if (Object.entries(patch).some(([key, value]) => value !== undefined && !QUIET_THREAD_KEYS.has(key))) {
      sql.push("updated_at = ?");
      params.push(this.clock.now());
    }
    this.transaction(() => {
      try {
        const res = this.db.query(`UPDATE threads SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
        if (res.changes === 0) throw new CcxError("not_found", `thread ${id} not found`);
      } catch (err) {
        if (err instanceof CcxError) throw err;
        mapError(err, `thread ${id}`);
      }
      // Nested under another thread: the thread and everything below it join that tree's group.
      if (typeof patch.parentThreadId === "string") {
        this.setSubtreeGroup(id, this.threadGroupId(patch.parentThreadId));
      }
    });
    return this.mustGetThread(id);
  }

  // -- thread groups --------------------------------------------------------------------------

  insertGroup(g: ThreadGroup): ThreadGroup {
    if (!this.exists("projects", g.projectId)) throw new CcxError("not_found", `project ${g.projectId} not found`);
    try {
      this.db
        .query(
          `INSERT INTO thread_groups (id, project_id, name, color, sort_order, collapsed, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(g.id, g.projectId, g.name, g.color, g.order, g.collapsed ? 1 : 0, g.createdAt);
    } catch (err) {
      mapError(err, `group ${g.id}`);
    }
    return this.mustGetGroup(g.id);
  }

  getGroup(id: string): ThreadGroup | undefined {
    const row = this.db.query<GroupRow, [string]>("SELECT * FROM thread_groups WHERE id = ?").get(id);
    return row ? toGroup(row) : undefined;
  }

  listGroups(projectId?: string): ThreadGroup[] {
    const order = "g.sort_order, g.created_at, g.id";
    const rows =
      projectId === undefined
        ? this.db
            .query<GroupRow, []>(
              `SELECT g.* FROM thread_groups g JOIN projects p ON p.id = g.project_id
               ORDER BY p.created_at, p.id, ${order}`,
            )
            .all()
        : this.db
            .query<GroupRow, [string]>(`SELECT g.* FROM thread_groups g WHERE g.project_id = ? ORDER BY ${order}`)
            .all(projectId);
    return rows.map(toGroup);
  }

  updateGroup(id: string, patch: GroupPatch): ThreadGroup {
    const { sql, params } = setClause(patch, { name: "name", color: "color", collapsed: "collapsed" });
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE thread_groups SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `group ${id} not found`);
    }
    return this.mustGetGroup(id);
  }

  reorderGroups(projectId: string, ids: readonly string[]): ThreadGroup[] {
    return this.transaction(() => {
      const changed: string[] = [];
      ids.forEach((id, index) => {
        const res = this.db
          .query("UPDATE thread_groups SET sort_order = ? WHERE id = ? AND project_id = ? AND sort_order != ?")
          .run(index, id, projectId, index);
        if (res.changes > 0) changed.push(id);
      });
      return changed.map((id) => this.mustGetGroup(id));
    });
  }

  deleteGroup(id: string): string[] | undefined {
    return this.transaction(() => {
      if (!this.exists("thread_groups", id)) return undefined;
      const members = this.db
        .query<{ id: string }, [string]>("SELECT id FROM threads WHERE group_id = ? ORDER BY created_at, id")
        .all(id)
        .map((r) => r.id);
      this.db.query("UPDATE threads SET group_id = NULL, updated_at = ? WHERE group_id = ?").run(this.clock.now(), id);
      this.db.query("DELETE FROM thread_groups WHERE id = ?").run(id);
      return members;
    });
  }

  setThreadGroup(threadId: string, groupId: string | null): Thread[] {
    return this.transaction(() => {
      const row = this.db
        .query<{ project_id: string }, [string]>("SELECT project_id FROM threads WHERE id = ?")
        .get(threadId);
      if (!row) throw new CcxError("not_found", `thread ${threadId} not found`);
      const target = this.checkGroup(groupId ?? undefined, row.project_id);
      return this.attachSessions(this.setSubtreeGroup(this.rootOf(threadId), target));
    });
  }

  /** `groupId` when it is a group of `projectId` (null when undefined). */
  private checkGroup(groupId: string | undefined, projectId: string): string | null {
    if (groupId === undefined) return null;
    const group = this.getGroup(groupId);
    if (!group) throw new CcxError("not_found", `group ${groupId} not found`);
    if (group.projectId !== projectId) {
      throw new CcxError("bad_request", `group ${groupId} belongs to another project`);
    }
    return groupId;
  }

  private threadGroupId(threadId: string): string | null {
    return (
      this.db.query<{ group_id: string | null }, [string]>("SELECT group_id FROM threads WHERE id = ?").get(threadId)
        ?.group_id ?? null
    );
  }

  /** Root of the thread's tree (follows parent_thread_id; stops on a cycle, which the service never makes). */
  private rootOf(threadId: string): string {
    const row = this.db
      .query<{ id: string }, [string]>(
        `WITH RECURSIVE up(id, parent, depth) AS (
           SELECT id, parent_thread_id, 0 FROM threads WHERE id = ?
           UNION
           SELECT t.id, t.parent_thread_id, up.depth + 1 FROM threads t JOIN up ON t.id = up.parent
           WHERE up.depth < 10000
         )
         SELECT id FROM up ORDER BY depth DESC LIMIT 1`,
      )
      .get(threadId);
    return row?.id ?? threadId;
  }

  /** Sets the group of `threadId` and all its descendants; returns the rows that changed (updatedAt bumped). */
  private setSubtreeGroup(threadId: string, groupId: string | null): ThreadRow[] {
    const tree = `WITH RECURSIVE d(id) AS (
        SELECT ? UNION SELECT t.id FROM threads t JOIN d ON t.parent_thread_id = d.id
      )`;
    const ids = this.db
      .query<{ id: string }, [string, string | null]>(
        `${tree} SELECT t.id FROM threads t JOIN d ON d.id = t.id WHERE t.group_id IS NOT ?`,
      )
      .all(threadId, groupId)
      .map((r) => r.id);
    if (ids.length === 0) return [];
    const now = this.clock.now();
    for (const id of ids) {
      this.db.query("UPDATE threads SET group_id = ?, updated_at = ? WHERE id = ?").run(groupId, now, id);
    }
    return this.db
      .query<ThreadRow, string[]>(
        `SELECT * FROM threads WHERE id IN (${placeholders(ids.length)}) ORDER BY created_at, id`,
      )
      .all(...ids);
  }

  // -- child terminals ------------------------------------------------------------------------

  insertTerminal(t: AuxTerminal): AuxTerminal {
    if (!this.exists("threads", t.threadId)) throw new CcxError("not_found", `thread ${t.threadId} not found`);
    try {
      this.db
        .query(
          `INSERT INTO aux_terminals (id, thread_id, title, user_title, cwd, lane_id, command, ports, exited, last_exit,
             created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.id,
          t.threadId,
          t.title,
          t.userTitle ? 1 : 0,
          t.cwd,
          n(t.laneId),
          n(t.command),
          JSON.stringify(t.ports ?? []),
          t.exited ? 1 : 0,
          t.lastExit ? JSON.stringify(t.lastExit) : null,
          t.createdAt,
        );
    } catch (err) {
      mapError(err, `terminal ${t.id}`);
    }
    return this.getTerminal(t.id) as AuxTerminal;
  }

  getTerminal(id: string): AuxTerminal | undefined {
    const row = this.db.query<TerminalRow, [string]>("SELECT * FROM aux_terminals WHERE id = ?").get(id);
    return row ? toTerminal(row) : undefined;
  }

  listTerminals(threadId?: string): AuxTerminal[] {
    const rows =
      threadId === undefined
        ? this.db
            .query<TerminalRow, []>(
              `SELECT a.* FROM aux_terminals a JOIN threads t ON t.id = a.thread_id
               ORDER BY t.created_at, t.id, a.created_at, a.id`,
            )
            .all()
        : this.db
            .query<TerminalRow, [string]>("SELECT * FROM aux_terminals WHERE thread_id = ? ORDER BY created_at, id")
            .all(threadId);
    return rows.map(toTerminal);
  }

  updateTerminal(id: string, patch: TerminalPatch): AuxTerminal {
    const { sql, params } = setClause(patch, {
      title: "title",
      userTitle: "user_title",
      command: "command",
      ports: "ports",
      exited: "exited",
      lastExit: "last_exit",
    });
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE aux_terminals SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `terminal ${id} not found`);
    }
    const t = this.getTerminal(id);
    if (!t) throw new CcxError("not_found", `terminal ${id} not found`);
    return t;
  }

  deleteTerminal(id: string): boolean {
    return this.db.query("DELETE FROM aux_terminals WHERE id = ?").run(id).changes > 0;
  }

  private mustGetGroup(id: string): ThreadGroup {
    const g = this.getGroup(id);
    if (!g) throw new CcxError("not_found", `group ${id} not found`);
    return g;
  }

  deleteThread(id: string): boolean {
    return this.transaction(() => {
      // Children survive as roots (FK ON DELETE SET NULL); bump updatedAt so clients notice.
      this.db.query("UPDATE threads SET updated_at = ? WHERE parent_thread_id = ?").run(this.clock.now(), id);
      return this.db.query("DELETE FROM threads WHERE id = ?").run(id).changes > 0;
    });
  }

  createThreadWithSession(thread: Thread, session: Session): Thread {
    if (session.threadId !== thread.id) {
      throw new CcxError("bad_request", `session ${session.id} belongs to ${session.threadId}, not ${thread.id}`);
    }
    return this.transaction(() => {
      this.insertThreadRow({ ...thread, activeSessionId: session.id });
      this.upsertSessionRow(session);
      return this.mustGetThread(thread.id);
    });
  }

  activateSession(session: Session): Thread {
    return this.transaction(() => {
      this.upsertSessionRow(session);
      return this.updateThread(session.threadId, { activeSessionId: session.id });
    });
  }

  private mustGetThread(id: string): Thread {
    const t = this.getThread(id);
    if (!t) throw new CcxError("not_found", `thread ${id} not found`);
    return t;
  }

  private exists(table: "projects" | "threads" | "thread_groups", id: string): boolean {
    return this.db.query<{ x: number }, [string]>(`SELECT 1 AS x FROM ${table} WHERE id = ?`).get(id) !== null;
  }

  private requireThread(id: string): void {
    if (!this.exists("threads", id)) throw new CcxError("not_found", `thread ${id} not found`);
  }

  // -- sessions -------------------------------------------------------------------------------

  upsertSession(s: Session): Session {
    this.transaction(() => this.upsertSessionRow(s));
    return this.getSession(s.id) as Session;
  }

  private upsertSessionRow(s: Session): void {
    this.requireThread(s.threadId);
    try {
      this.db
        .query(
          `INSERT INTO sessions (id, thread_id, transcript_path, cwd, started_at, source, parent_session_id, parent_via,
             parent_candidates, fork_point_message_uuid, ended_at, end_reason, agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id, transcript_path = excluded.transcript_path,
             cwd = excluded.cwd, started_at = excluded.started_at, source = excluded.source,
             parent_session_id = coalesce(excluded.parent_session_id, sessions.parent_session_id),
             parent_via = coalesce(excluded.parent_via, sessions.parent_via),
             parent_candidates = coalesce(excluded.parent_candidates, sessions.parent_candidates),
             fork_point_message_uuid = coalesce(excluded.fork_point_message_uuid, sessions.fork_point_message_uuid),
             ended_at = excluded.ended_at, end_reason = excluded.end_reason`,
        )
        // Lineage is never cleared by a re-upsert (SessionStart(resume) knows none); ended_* are, because
        // a new SessionStart means the session is live again. A session never changes its agent.
        .run(
          s.id,
          s.threadId,
          s.transcriptPath,
          s.cwd,
          s.startedAt,
          s.source,
          n(s.parentSessionId),
          n(s.parentVia),
          s.parentCandidates === undefined ? null : JSON.stringify(s.parentCandidates),
          n(s.forkPointMessageUuid),
          n(s.endedAt),
          n(s.endReason),
          s.agent ?? DEFAULT_AGENT,
        );
    } catch (err) {
      mapError(err, `session ${s.id}`);
    }
  }

  getSession(id: string): Session | undefined {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? toSession(row) : undefined;
  }

  getSessionHandoff(id: string): SessionHandoff | undefined {
    const row = this.db
      .query<{ handoff: string | null }, [string]>("SELECT handoff FROM sessions WHERE id = ?")
      .get(id);
    return toSessionHandoff(row?.handoff ?? null);
  }

  listSessions(filter: SessionFilter = {}): Session[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.threadId !== undefined) {
      where.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.parentSessionId !== undefined) {
      where.push("parent_session_id = ?");
      params.push(filter.parentSessionId);
    }
    if (filter.open !== undefined) where.push(filter.open ? "ended_at IS NULL" : "ended_at IS NOT NULL");
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .query<SessionRow, Param[]>(`SELECT * FROM sessions ${whereSql} ORDER BY started_at, id`)
      .all(...params)
      .map(toSession);
  }

  updateSession(id: string, patch: SessionPatch): Session {
    const { parentCandidates, ...rest } = patch;
    const encoded: Record<string, unknown> = { ...rest };
    if (parentCandidates !== undefined) {
      encoded.parentCandidates = parentCandidates === null ? null : JSON.stringify(parentCandidates);
    }
    const { sql, params } = setClause(encoded, SESSION_PATCH_COLUMNS);
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE sessions SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `session ${id} not found`);
    }
    const s = this.getSession(id);
    if (!s) throw new CcxError("not_found", `session ${id} not found`);
    return s;
  }

  // -- agents ---------------------------------------------------------------------------------

  upsertAgent(a: Agent): Agent {
    this.requireThread(a.threadId);
    try {
      this.db
        .query(
          `INSERT INTO agents (id, thread_id, session_id, kind, label, status, started_at, ended_at, transcript_path,
             agent_id, background_task_id, parent_agent_id, agent_type, output_path, summary, exit_code, turn_ended_at,
             workflow, doing)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id, session_id = excluded.session_id,
             kind = excluded.kind, label = excluded.label, status = excluded.status, started_at = excluded.started_at,
             ended_at = excluded.ended_at, transcript_path = excluded.transcript_path, agent_id = excluded.agent_id,
             background_task_id = excluded.background_task_id, parent_agent_id = excluded.parent_agent_id,
             agent_type = excluded.agent_type, output_path = excluded.output_path, summary = excluded.summary,
             exit_code = excluded.exit_code, turn_ended_at = excluded.turn_ended_at,
             workflow = excluded.workflow, doing = excluded.doing`,
        )
        .run(
          a.id,
          a.threadId,
          a.sessionId,
          a.kind,
          a.label,
          a.status,
          a.startedAt,
          n(a.endedAt),
          n(a.transcriptPath),
          n(a.agentId),
          n(a.backgroundTaskId),
          n(a.parentAgentId),
          n(a.agentType),
          n(a.outputPath),
          n(a.summary),
          n(a.exitCode),
          n(a.turnEndedAt),
          a.workflow ? JSON.stringify(a.workflow) : null,
          n(a.doing),
        );
    } catch (err) {
      mapError(err, `agent ${a.id}`);
    }
    return this.getAgent(a.id) as Agent;
  }

  getAgent(id: string): Agent | undefined {
    const row = this.db.query<AgentRow, [string]>("SELECT * FROM agents WHERE id = ?").get(id);
    return row ? toAgent(row) : undefined;
  }

  listAgents(filter: AgentFilter = {}): Agent[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.threadId !== undefined) {
      where.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.status !== undefined) {
      if (filter.status.length === 0) return [];
      where.push(`status IN (${placeholders(filter.status.length)})`);
      params.push(...filter.status);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.agentId !== undefined) {
      where.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.backgroundTaskId !== undefined) {
      where.push("background_task_id = ?");
      params.push(filter.backgroundTaskId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .query<AgentRow, Param[]>(`SELECT * FROM agents ${whereSql} ORDER BY started_at, id`)
      .all(...params)
      .map(toAgent);
  }

  /** Every open agent, and of each thread the newest ended shells (SNAPSHOT_ENDED_AGENTS) and subagents. */
  private snapshotAgents(): Agent[] {
    const open = OPEN_AGENT_STATUSES.map((s) => `'${s}'`).join(", ");
    return this.db
      .query<AgentRow, []>(
        `SELECT * FROM (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY thread_id, kind, status IN (${open}) ORDER BY started_at DESC, id DESC
           ) AS n FROM agents
         ) WHERE status IN (${open}) OR n <= IIF(kind = 'subagent', ${SNAPSHOT_ENDED_SUBAGENTS}, ${SNAPSHOT_ENDED_AGENTS})
         ORDER BY started_at, id`,
      )
      .all()
      .map(toAgent);
  }

  updateAgent(id: string, patch: AgentPatch): Agent {
    const { sql, params } = setClause(patch, AGENT_PATCH_COLUMNS);
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE agents SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `agent ${id} not found`);
    }
    const a = this.getAgent(id);
    if (!a) throw new CcxError("not_found", `agent ${id} not found`);
    return a;
  }

  markRunningAgentsInterrupted(endedAt: number, filter: { threadId?: string; sessionId?: string } = {}): Agent[] {
    return this.transaction(() => {
      const open = this.listAgents({ ...filter, status: OPEN_AGENT_STATUSES });
      const update = this.db.query("UPDATE agents SET status = 'interrupted', ended_at = ? WHERE id = ?");
      for (const a of open) update.run(endedAt, a.id);
      return open.map((a) => this.getAgent(a.id) as Agent);
    });
  }

  // -- permissions ----------------------------------------------------------------------------

  insertPermission(p: PermissionRequest): PermissionRequest {
    this.requireThread(p.threadId);
    try {
      this.db
        .query(
          `INSERT INTO permissions (id, thread_id, session_id, tool_name, tool_input, status, message, created_at,
             resolved_at, input_digest, expires_at, summary, tool_use_id, permission_mode, decided_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          p.id,
          p.threadId,
          n(p.sessionId),
          p.toolName,
          jsonObject(p.toolInput, "toolInput"),
          p.status,
          n(p.message),
          p.createdAt,
          n(p.resolvedAt),
          p.inputDigest,
          p.expiresAt,
          n(p.summary),
          n(p.toolUseId),
          n(p.permissionMode),
          n(p.decidedBy),
        );
    } catch (err) {
      mapError(err, `permission ${p.id}`);
    }
    return this.getPermission(p.id) as PermissionRequest;
  }

  getPermission(id: string): PermissionRequest | undefined {
    const row = this.db.query<PermissionRow, [string]>("SELECT * FROM permissions WHERE id = ?").get(id);
    return row ? toPermission(row) : undefined;
  }

  listPermissions(filter: PermissionFilter = {}): PermissionRequest[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.threadId !== undefined) {
      where.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.status !== undefined) {
      if (filter.status.length === 0) return [];
      where.push(`status IN (${placeholders(filter.status.length)})`);
      params.push(...filter.status);
    }
    if (filter.expiresBefore !== undefined) {
      where.push("expires_at <= ?");
      params.push(filter.expiresBefore);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    // Ids are random: of two asked in the same millisecond, the first one stays first.
    return this.db
      .query<PermissionRow, Param[]>(`SELECT * FROM permissions ${whereSql} ORDER BY created_at, rowid`)
      .all(...params)
      .map(toPermission);
  }

  latestPermission(
    threadId: string,
    status: readonly PermissionRequest["status"][],
    since: number,
  ): PermissionRequest | undefined {
    const row = this.db
      .query<PermissionRow, Param[]>(
        `SELECT * FROM permissions WHERE thread_id = ? AND created_at >= ? AND status IN (${placeholders(status.length)})
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(threadId, since, ...status);
    return row ? toPermission(row) : undefined;
  }

  updatePermission(id: string, patch: PermissionPatch): PermissionRequest {
    const { sql, params } = setClause(patch, PERMISSION_PATCH_COLUMNS);
    if (sql.length > 0) {
      const res = this.db.query(`UPDATE permissions SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `permission ${id} not found`);
    }
    const p = this.getPermission(id);
    if (!p) throw new CcxError("not_found", `permission ${id} not found`);
    return p;
  }

  settlePermission(id: string, settle: PermissionSettle, guard: PermissionGuard): PermissionSettleResult {
    return this.transaction((): PermissionSettleResult => {
      const current = this.getPermission(id);
      if (!current) return { ok: false, reason: "not_found" };
      if (
        (guard.threadId !== undefined && guard.threadId !== current.threadId) ||
        (guard.inputDigest !== undefined && guard.inputDigest !== current.inputDigest)
      ) {
        return { ok: false, reason: "mismatch", permission: current };
      }
      if (current.status !== "pending") return { ok: false, reason: "not_pending", permission: current };
      if (settle.status !== "expired" && current.expiresAt <= guard.now) {
        return { ok: false, reason: "expired", permission: current };
      }
      const res = this.db
        .query(
          `UPDATE permissions SET status = ?, decided_by = ?, message = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(settle.status, settle.decidedBy, n(settle.message), guard.now, id);
      if (res.changes === 0) return { ok: false, reason: "not_pending", permission: current };
      return { ok: true, permission: this.getPermission(id) as PermissionRequest };
    });
  }

  // -- statusline -----------------------------------------------------------------------------

  upsertStatusline(s: Statusline): Statusline {
    this.requireThread(s.threadId);
    // Latest sample wins: an out-of-order older sample never overwrites a newer one.
    const res = this.db
      .query(
        `INSERT INTO statuslines (thread_id, model, cost_usd, context_pct, context_tokens, limit_5h_pct, limit_7d_pct, raw, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET model = excluded.model, cost_usd = excluded.cost_usd,
           context_pct = excluded.context_pct, context_tokens = excluded.context_tokens,
           limit_5h_pct = excluded.limit_5h_pct, limit_7d_pct = excluded.limit_7d_pct, raw = excluded.raw,
           updated_at = excluded.updated_at
         WHERE excluded.updated_at >= statuslines.updated_at`,
      )
      .run(
        s.threadId,
        n(s.model),
        n(s.costUsd),
        n(s.contextPct),
        n(s.contextTokens),
        n(s.limit5hPct),
        n(s.limit7dPct),
        jsonObject(s.raw, "raw"),
        s.updatedAt,
      );
    // Read back only when the stored sample is not this one.
    return res.changes > 0
      ? { ...s, ...limitResets(s.raw), ...agentLimits(s.raw) }
      : (this.getStatusline(s.threadId) as Statusline);
  }

  getStatusline(threadId: string): Statusline | undefined {
    const row = this.db.query<StatuslineRow, [string]>("SELECT * FROM statuslines WHERE thread_id = ?").get(threadId);
    return row ? toStatusline(row) : undefined;
  }

  listStatuslines(): Statusline[] {
    return this.db
      .query<StatuslineRow, []>("SELECT * FROM statuslines ORDER BY updated_at, thread_id")
      .all()
      .map(toStatusline);
  }

  // -- lane attribution (ADR 0003) ------------------------------------------------------------

  setLaneOwner(worktreePath: string, threadId: string, at: number): boolean {
    try {
      const res = this.db
        .query("INSERT OR IGNORE INTO lane_owners (worktree_path, thread_id, attributed_at) VALUES (?, ?, ?)")
        .run(worktreePath, threadId, at);
      return res.changes > 0;
    } catch (err) {
      mapError(err, `lane owner of ${worktreePath}`);
    }
  }

  listLaneOwners(): LaneOwner[] {
    return this.db
      .query<{ worktree_path: string; thread_id: string }, []>(
        "SELECT worktree_path, thread_id FROM lane_owners ORDER BY attributed_at, worktree_path",
      )
      .all()
      .map((r) => ({ worktreePath: r.worktree_path, threadId: r.thread_id }));
  }

  deleteLaneOwner(worktreePath: string): boolean {
    return this.db.query("DELETE FROM lane_owners WHERE worktree_path = ?").run(worktreePath).changes > 0;
  }

  // -- snapshot -------------------------------------------------------------------------------

  // -- devices --------------------------------------------------------------------------------

  insertDevice(d: Device, tokenSha256: string): Device {
    try {
      this.db
        .query(
          "INSERT INTO devices (id, name, token_sha256, created_at, last_seen_at, login, node) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(d.id, d.name, tokenSha256, d.createdAt, n(d.lastSeenAt), n(d.login), n(d.node));
    } catch (err) {
      mapError(err, `device ${d.id}`);
    }
    return this.getDevice(d.id)?.device as Device;
  }

  getDevice(id: string): { device: Device; tokenSha256: string } | undefined {
    const row = this.db.query<DeviceRow, [string]>("SELECT * FROM devices WHERE id = ?").get(id);
    return row ? { device: toDevice(row), tokenSha256: row.token_sha256 } : undefined;
  }

  listDevices(): Device[] {
    return this.db.query<DeviceRow, []>("SELECT * FROM devices ORDER BY created_at, id").all().map(toDevice);
  }

  touchDevice(id: string, at: number): void {
    this.db.query("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(at, id);
  }

  deleteDevice(id: string): boolean {
    return this.db.query("DELETE FROM devices WHERE id = ?").run(id).changes > 0;
  }

  snapshot(seq: number): StateSnapshot {
    // One read transaction so the snapshot is consistent across tables.
    return this.db
      .transaction(() => ({
        seq,
        projects: this.listProjects(),
        threads: this.listThreads(),
        sessions: this.listSessions(),
        agents: this.snapshotAgents(),
        permissions: this.listPermissions({ status: ["pending"] }),
        statuslines: this.listStatuslines(),
        groups: this.listGroups(),
        terminals: this.listTerminals(),
      }))
      .deferred();
  }
}

/** Opens (creating and migrating if needed) the SQLite store at `opts.path`. */
export function createStore(opts: StoreOptions): SqliteStore {
  return new SqliteStoreImpl(opts);
}

/**
 * An older build cannot open the file once it is migrated: what it was before stays beside it as `ccx.db.v<version>`,
 * the newest one only. Without room for it on the disk the daemon starts all the same.
 */
function keepCopy(db: Database, path: string): void {
  const version = schemaVersion(db);
  if (version === 0 || version >= latestVersion()) return;
  const name = `${basename(path)}.v${version}`;
  const copy = join(dirname(path), name);
  try {
    rmSync(`${copy}.part`, { force: true });
    db.run("VACUUM INTO ?", [`${copy}.part`]);
    chmodSync(`${copy}.part`, 0o600);
    renameSync(`${copy}.part`, copy);
    for (const f of readdirSync(dirname(path))) {
      if (f !== name && f.startsWith(`${basename(path)}.v`)) rmSync(join(dirname(path), f), { force: true });
    }
  } catch {
    rmSync(`${copy}.part`, { force: true });
  }
}
