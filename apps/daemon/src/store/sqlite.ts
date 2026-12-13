/**
 * Store implementation on bun:sqlite (SPEC §4.6: the daemon's only durable state).
 *
 * Durability: WAL + synchronous=NORMAL. A committed transaction survives a process kill (SIGKILL);
 * on power loss the last few commits may roll back, but the file is never corrupted.
 * Every multi-row write runs in one IMMEDIATE transaction.
 */
import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Agent, PermissionRequest, Project, Session, StateSnapshot, Statusline, Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import type {
  AgentFilter,
  AgentPatch,
  Clock,
  PermissionFilter,
  PermissionPatch,
  ProjectPatch,
  Store,
  StoreOptions,
  ThreadFilter,
  ThreadPatch,
} from "../interfaces";
import { migrate, schemaVersion } from "./migrations";
import {
  type AgentRow,
  jsonObject,
  n,
  type PermissionRow,
  type ProjectRow,
  type SessionRow,
  type StatuslineRow,
  type ThreadRow,
  toAgent,
  toPermission,
  toProject,
  toSession,
  toStatusline,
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

export type SqliteStore = Store & ThreadQueries & { readonly schemaVersion: number; readonly journalMode: string };

type Param = string | number | null;

const THREAD_PATCH_COLUMNS = {
  title: "title",
  status: "status",
  statusNote: "status_note",
  activeSessionId: "active_session_id",
  forkPointMessageUuid: "fork_point_message_uuid",
  pinned: "pinned",
  worktreePath: "worktree_path",
  branch: "branch",
} as const satisfies Record<keyof ThreadPatch, string>;

const AGENT_PATCH_COLUMNS = {
  status: "status",
  endedAt: "ended_at",
  label: "label",
  transcriptPath: "transcript_path",
} as const satisfies Record<keyof AgentPatch, string>;

const PERMISSION_PATCH_COLUMNS = {
  status: "status",
  resolvedAt: "resolved_at",
  reason: "reason",
} as const satisfies Record<keyof PermissionPatch, string>;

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
function setClause(patch: object, columns: Readonly<Record<string, string>>): { sql: string[]; params: Param[] } {
  const sql: string[] = [];
  const params: Param[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const column = columns[key];
    if (column === undefined) throw new CcxError("bad_request", `field "${key}" cannot be updated`);
    sql.push(`${column} = ?`);
    params.push(typeof value === "boolean" ? (value ? 1 : 0) : (value as Param));
  }
  return { sql, params };
}

class SqliteStoreImpl implements SqliteStore {
  private readonly db: Database;
  private readonly clock: Clock;
  readonly journalMode: string;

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
        .query("INSERT INTO projects (id, name, repo_path, pinned, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(p.id, p.name, p.repoPath, p.pinned ? 1 : 0, p.createdAt);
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
    const { sql, params } = setClause(patch, { name: "name", pinned: "pinned" });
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

  insertThread(t: Thread): Thread {
    return this.transaction(() => {
      this.insertThreadRow(t);
      return this.mustGetThread(t.id);
    });
  }

  private insertThreadRow(t: Thread): void {
    if (t.parentThreadId === t.id) throw new CcxError("bad_request", `thread ${t.id} cannot be its own parent`);
    if (!this.exists("projects", t.projectId)) throw new CcxError("not_found", `project ${t.projectId} not found`);
    if (t.parentThreadId !== undefined && !this.exists("threads", t.parentThreadId)) {
      throw new CcxError("not_found", `parent thread ${t.parentThreadId} not found`);
    }
    try {
      this.db
        .query(
          `INSERT INTO threads (id, project_id, title, kind, parent_thread_id, fork_point_message_uuid,
             worktree_path, branch, tmux_window, status, status_note, active_session_id, pinned, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.id,
          t.projectId,
          t.title,
          t.kind,
          n(t.parentThreadId),
          n(t.forkPointMessageUuid),
          t.worktreePath,
          t.branch,
          t.tmuxWindow,
          t.status,
          n(t.statusNote),
          n(t.activeSessionId),
          t.pinned ? 1 : 0,
          t.createdAt,
          t.updatedAt,
        );
    } catch (err) {
      mapError(err, `thread ${t.id}`);
    }
  }

  getThread(id: string): Thread | undefined {
    const row = this.db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ?").get(id);
    if (!row) return undefined;
    const ids = this.db
      .query<{ id: string }, [string]>("SELECT id FROM sessions WHERE thread_id = ? ORDER BY started_at, id")
      .all(id)
      .map((r) => r.id);
    return toThread(row, ids);
  }

  listThreads(filter: ThreadFilter = {}): Thread[] {
    return this.selectThreads(filter, "t.created_at, t.id");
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
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .query<ThreadRow, Param[]>(`SELECT t.* FROM threads t ${whereSql} ORDER BY ${orderBy}`)
      .all(...params);
    return this.attachSessions(rows);
  }

  /** One extra query for all sessions of `rows`, grouped in JS (avoids N+1). */
  private attachSessions(rows: ThreadRow[]): Thread[] {
    if (rows.length === 0) return [];
    const byThread = new Map<string, string[]>(rows.map((r) => [r.id, []]));
    const ids = [...byThread.keys()];
    // Chunk to stay far below SQLITE_MAX_VARIABLE_NUMBER.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const sessions = this.db
        .query<{ id: string; thread_id: string }, string[]>(
          `SELECT id, thread_id FROM sessions WHERE thread_id IN (${placeholders(chunk.length)})
           ORDER BY started_at, id`,
        )
        .all(...chunk);
      for (const s of sessions) byThread.get(s.thread_id)?.push(s.id);
    }
    return rows.map((r) => toThread(r, byThread.get(r.id) ?? []));
  }

  updateThread(id: string, patch: ThreadPatch): Thread {
    const { sql, params } = setClause(patch, THREAD_PATCH_COLUMNS);
    sql.push("updated_at = ?");
    params.push(this.clock.now());
    try {
      const res = this.db.query(`UPDATE threads SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
      if (res.changes === 0) throw new CcxError("not_found", `thread ${id} not found`);
    } catch (err) {
      if (err instanceof CcxError) throw err;
      mapError(err, `thread ${id}`);
    }
    return this.mustGetThread(id);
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

  private exists(table: "projects" | "threads", id: string): boolean {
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
          `INSERT INTO sessions (id, thread_id, transcript_path, cwd, started_at, source) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id, transcript_path = excluded.transcript_path,
             cwd = excluded.cwd, started_at = excluded.started_at, source = excluded.source`,
        )
        .run(s.id, s.threadId, s.transcriptPath, s.cwd, s.startedAt, s.source);
    } catch (err) {
      mapError(err, `session ${s.id}`);
    }
  }

  getSession(id: string): Session | undefined {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? toSession(row) : undefined;
  }

  listSessions(filter: { threadId?: string } = {}): Session[] {
    const rows =
      filter.threadId === undefined
        ? this.db.query<SessionRow, []>("SELECT * FROM sessions ORDER BY started_at, id").all()
        : this.db
            .query<SessionRow, [string]>("SELECT * FROM sessions WHERE thread_id = ? ORDER BY started_at, id")
            .all(filter.threadId);
    return rows.map(toSession);
  }

  // -- agents ---------------------------------------------------------------------------------

  upsertAgent(a: Agent): Agent {
    this.requireThread(a.threadId);
    try {
      this.db
        .query(
          `INSERT INTO agents (id, thread_id, session_id, kind, label, status, started_at, ended_at, transcript_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id, session_id = excluded.session_id,
             kind = excluded.kind, label = excluded.label, status = excluded.status, started_at = excluded.started_at,
             ended_at = excluded.ended_at, transcript_path = excluded.transcript_path`,
        )
        .run(a.id, a.threadId, a.sessionId, a.kind, a.label, a.status, a.startedAt, n(a.endedAt), n(a.transcriptPath));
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
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .query<AgentRow, Param[]>(`SELECT * FROM agents ${whereSql} ORDER BY started_at, id`)
      .all(...params)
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

  markRunningAgentsInterrupted(endedAt: number): Agent[] {
    return this.transaction(() => {
      const ids = this.db
        .query<{ id: string }, []>("SELECT id FROM agents WHERE status = 'running' ORDER BY started_at, id")
        .all()
        .map((r) => r.id);
      if (ids.length === 0) return [];
      this.db.query("UPDATE agents SET status = 'interrupted', ended_at = ? WHERE status = 'running'").run(endedAt);
      return ids.map((id) => this.getAgent(id) as Agent);
    });
  }

  // -- permissions ----------------------------------------------------------------------------

  insertPermission(p: PermissionRequest): PermissionRequest {
    this.requireThread(p.threadId);
    try {
      this.db
        .query(
          `INSERT INTO permissions (id, thread_id, session_id, tool_name, tool_input, status, reason, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          p.id,
          p.threadId,
          n(p.sessionId),
          p.toolName,
          jsonObject(p.toolInput, "toolInput"),
          p.status,
          n(p.reason),
          p.createdAt,
          n(p.resolvedAt),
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
    if (filter.status !== undefined) {
      if (filter.status.length === 0) return [];
      where.push(`status IN (${placeholders(filter.status.length)})`);
      params.push(...filter.status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .query<PermissionRow, Param[]>(`SELECT * FROM permissions ${whereSql} ORDER BY created_at, id`)
      .all(...params)
      .map(toPermission);
  }

  updatePermission(id: string, patch: PermissionPatch): PermissionRequest {
    const { sql, params } = setClause(patch, PERMISSION_PATCH_COLUMNS);
    const res = this.db.query(`UPDATE permissions SET ${sql.join(", ")} WHERE id = ?`).run(...params, id);
    if (res.changes === 0) throw new CcxError("not_found", `permission ${id} not found`);
    return this.getPermission(id) as PermissionRequest;
  }

  // -- statusline -----------------------------------------------------------------------------

  upsertStatusline(s: Statusline): Statusline {
    this.requireThread(s.threadId);
    // Latest sample wins: an out-of-order older sample never overwrites a newer one.
    this.db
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
    return this.getStatusline(s.threadId) as Statusline;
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

  // -- snapshot -------------------------------------------------------------------------------

  snapshot(seq: number): StateSnapshot {
    // One read transaction so the snapshot is consistent across tables.
    return this.db
      .transaction(() => ({
        seq,
        projects: this.listProjects(),
        threads: this.listThreads(),
        sessions: this.listSessions(),
        agents: this.listAgents(),
        permissions: this.listPermissions({ status: ["pending"] }),
        statuslines: this.listStatuslines(),
      }))
      .deferred();
  }
}

/** Opens (creating and migrating if needed) the SQLite store at `opts.path`. */
export function createStore(opts: StoreOptions): SqliteStore {
  return new SqliteStoreImpl(opts);
}
