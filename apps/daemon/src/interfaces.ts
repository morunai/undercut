/**
 * Daemon module contracts. Implementations live in the sibling folders (store/, tmux/, git/, ...);
 * everything else depends only on these interfaces so modules can be built and tested in isolation.
 *
 * Conventions:
 * - Timestamps are Unix epoch milliseconds (Clock.now()).
 * - Store methods are synchronous (bun:sqlite); everything that shells out is async.
 * - Failures surface as CcxError (src/errors.ts) so the server can map them to ErrorResponse.
 * - Items marked TODO(M0) depend on docs/adr/0001-poc.md and must stay stubs until it lands.
 */
import type {
  Agent,
  AgentStatus,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteThreadResponse,
  Event,
  EventOf,
  EventPayload,
  EventType,
  ForkThreadRequest,
  ForkThreadResponse,
  HookIngestRequest,
  HookIngestResponse,
  PermissionDecisionRequest,
  PermissionRequest,
  PermissionStatus,
  Project,
  PromptRequest,
  Session,
  StateSnapshot,
  Statusline,
  Thread,
  ThreadStatus,
  UpdateThreadRequest,
} from "@ccx/protocol";

// ---------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------

export interface Clock {
  /** Unix epoch milliseconds. */
  now(): number;
}

/** Daemon-assigned id kinds. Session ids and agent ids (tool_use_id) come from Claude Code. */
export type IdKind = "project" | "thread" | "permission";

export interface IdProvider {
  /**
   * `prj_` / `thr_` / `prm_` + 26-char lowercase ULID. Lexicographically sortable by creation time,
   * monotonic within a process, and safe as a tmux window name (no `:` or `.`).
   */
  newId(kind: IdKind): string;
}

export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------------------------
// Store (SQLite, bun:sqlite) — the only owner of organization state (SPEC §4.6)
// ---------------------------------------------------------------------------------------------

export interface StoreOptions {
  /** SQLite file path (Config.dbPath) or ":memory:" in tests. */
  path: string;
  clock: Clock;
}

export interface ProjectPatch {
  name?: string;
  pinned?: boolean;
}

/** Fields a thread update may change. `null` clears an optional field. */
export interface ThreadPatch {
  title?: string;
  status?: ThreadStatus;
  statusNote?: string | null;
  activeSessionId?: string | null;
  forkPointMessageUuid?: string | null;
  pinned?: boolean;
  worktreePath?: string;
  branch?: string;
}

export interface ThreadFilter {
  projectId?: string;
  parentThreadId?: string;
  status?: readonly ThreadStatus[];
}

export interface AgentFilter {
  threadId?: string;
  sessionId?: string;
  status?: readonly AgentStatus[];
}

export interface AgentPatch {
  status?: AgentStatus;
  endedAt?: number;
  label?: string;
  transcriptPath?: string;
}

export interface PermissionFilter {
  threadId?: string;
  status?: readonly PermissionStatus[];
}

export interface PermissionPatch {
  status: PermissionStatus;
  resolvedAt?: number;
  reason?: string;
}

/**
 * Persistence contract.
 * - get* returns undefined when absent; update* throws CcxError("not_found").
 * - insert* throws CcxError("conflict") on a duplicate id (and duplicate Project.repoPath).
 * - Thread.sessionIds is derived from Session rows (ordered by startedAt, then id); insertThread
 *   ignores the field and updateThread cannot set it. updateThread sets updatedAt = clock.now().
 * - deleteThread removes the thread's sessions, agents, statusline and permissions; it does NOT
 *   touch child forks (ThreadService decides what happens to them).
 * - list* results are ordered by creation time ascending.
 */
export interface Store {
  insertProject(project: Project): Project;
  getProject(id: string): Project | undefined;
  getProjectByRepoPath(repoPath: string): Project | undefined;
  listProjects(): Project[];
  updateProject(id: string, patch: ProjectPatch): Project;
  /** Throws CcxError("conflict") while the project still has threads. */
  deleteProject(id: string): boolean;

  insertThread(thread: Thread): Thread;
  getThread(id: string): Thread | undefined;
  listThreads(filter?: ThreadFilter): Thread[];
  updateThread(id: string, patch: ThreadPatch): Thread;
  deleteThread(id: string): boolean;

  /** Insert or replace by id. Does not change Thread.activeSessionId (ThreadService does). */
  upsertSession(session: Session): Session;
  getSession(id: string): Session | undefined;
  listSessions(filter?: { threadId?: string }): Session[];

  upsertAgent(agent: Agent): Agent;
  getAgent(id: string): Agent | undefined;
  listAgents(filter?: AgentFilter): Agent[];
  updateAgent(id: string, patch: AgentPatch): Agent;
  /** Recovery: every `running` agent becomes `interrupted` with endedAt; returns the changed rows. */
  markRunningAgentsInterrupted(endedAt: number): Agent[];

  insertPermission(permission: PermissionRequest): PermissionRequest;
  getPermission(id: string): PermissionRequest | undefined;
  listPermissions(filter?: PermissionFilter): PermissionRequest[];
  updatePermission(id: string, patch: PermissionPatch): PermissionRequest;

  /** One row per thread (latest sample wins). */
  upsertStatusline(statusline: Statusline): Statusline;
  getStatusline(threadId: string): Statusline | undefined;
  listStatuslines(): Statusline[];

  /** Full state for GET /v1/state; `permissions` holds pending requests only. */
  snapshot(seq: number): StateSnapshot;
  /** Runs fn in a SQLite transaction (nested calls join the outer one). */
  transaction<T>(fn: () => T): T;
  close(): void;
}

// ---------------------------------------------------------------------------------------------
// tmux — session `ccx`, one window per thread named by thread id (SPEC §4.1)
// ---------------------------------------------------------------------------------------------

export interface TmuxOptions {
  /** `tmux -L <socket>`; undefined = the user's default server (production). Tests always set one. */
  socket?: string;
  /** Session name; production is always "ccx". */
  sessionName: string;
  /** tmux binary (default "tmux"). */
  tmuxBin?: string;
}

/** Placeholder window created with the session so it exists before any thread; never listed. */
export const TMUX_PLACEHOLDER_WINDOW = "_ccx";

export type Env = Readonly<Record<string, string>>;

export interface TmuxWindowInfo {
  name: string;
  index: number;
  /** true when the pane's process exited (windows keep remain-on-exit so they can be respawned). */
  paneDead: boolean;
  panePid?: number;
  currentCommand?: string;
}

export interface CaptureOptions {
  /** Lines of scrollback to include above the visible pane (default 0). */
  scrollback?: number;
  /** Keep ANSI escapes (capture-pane -e). Default false. */
  ansi?: boolean;
}

export interface TmuxAdapter {
  readonly sessionName: string;
  /** true when a tmux server answers on the configured socket. */
  serverRunning(): Promise<boolean>;
  /** Start the server/session (detached, with TMUX_PLACEHOLDER_WINDOW) if missing. Idempotent. */
  ensureSession(): Promise<void>;
  /**
   * Create a detached window `name` in the session running argv `cmd` (exec'd directly, no shell)
   * in `cwd` with extra `env` (tmux -e). Throws CcxError("conflict") if the window already exists.
   */
  newWindow(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void>;
  /** Replace the window's process (respawn-window -k) — used for lazy resume. */
  respawn(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void>;
  /** false if the window did not exist. */
  killWindow(name: string): Promise<boolean>;
  /** Windows of the session, excluding the placeholder. Empty if the server/session is gone. */
  listWindows(): Promise<TmuxWindowInfo[]>;
  hasWindow(name: string): Promise<boolean>;
  /** tmux key names (e.g. "Enter", "C-c", "Escape"); never literal user text. */
  sendKeys(name: string, keys: readonly string[]): Promise<void>;
  /**
   * Paste literal text via a tmux buffer (bracketed paste), then Enter when submit (default true).
   * Control characters other than tab/newline/CR are dropped (no escape sequences reach the TUI).
   */
  paste(name: string, text: string, opts?: { submit?: boolean }): Promise<void>;
  capture(name: string, opts?: CaptureOptions): Promise<string>;
}

// ---------------------------------------------------------------------------------------------
// git worktrees (SPEC §4.1)
// ---------------------------------------------------------------------------------------------

export interface WorktreeInfo {
  path: string;
  head: string;
  /** Short branch name; undefined when detached. */
  branch?: string;
}

export interface WorktreeManager {
  /** true if `path` is inside a git work tree. */
  isRepo(path: string): Promise<boolean>;
  /** Canonical top-level directory of the work tree containing `path`; undefined if not in one. */
  topLevel(path: string): Promise<string | undefined>;
  /** Branch that HEAD of the main checkout points to (e.g. "main"). */
  defaultBranch(repo: string): Promise<string>;
  /**
   * `git worktree add`. createBranch (default true) creates `branch` from baseRef (default HEAD);
   * otherwise checks out the existing branch. Throws CcxError("conflict") if path or branch exists.
   */
  add(repo: string, branch: string, path: string, opts?: { baseRef?: string; createBranch?: boolean }): Promise<void>;
  /** `git worktree remove` (+ prune). force discards local changes. */
  remove(repo: string, path: string, opts?: { force?: boolean }): Promise<void>;
  list(repo: string): Promise<WorktreeInfo[]>;
  /** true if `branch` is fully merged into `into` (default: defaultBranch). */
  isMerged(repo: string, branch: string, into?: string): Promise<boolean>;
  /** `git branch -d` (or -D with force). */
  deleteBranch(repo: string, branch: string, opts?: { force?: boolean }): Promise<void>;
  /** true if the work tree at `path` has uncommitted changes or untracked (non-ignored) files. */
  isDirty(path: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Events — typed in-process bus; the WS server fans these out (SPEC §3 Event, §4.7)
// ---------------------------------------------------------------------------------------------

/** `snapshot` is never published: the server builds one per WS connection with seq = lastSeq. */
export type BusEventType = Exclude<EventType, "snapshot">;
export type BusEvent = Exclude<Event, { type: "snapshot" }>;

export interface EventBus {
  /** Assigns seq (lastSeq + 1) and ts (Clock.now()), delivers synchronously, returns the event. */
  publish<T extends BusEventType>(type: T, payload: EventPayload<T>, threadId?: string): EventOf<T>;
  subscribe(listener: (event: BusEvent) => void): Unsubscribe;
  on<T extends BusEventType>(type: T, listener: (event: EventOf<T>) => void): Unsubscribe;
  /**
   * Buffered events with seq > `seq`, oldest first. undefined when the buffer no longer reaches back
   * that far (or seq is from the future / another daemon run): the client must re-snapshot.
   */
  since(seq: number): BusEvent[] | undefined;
  readonly lastSeq: number;
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

/** How a thread's claude process is (re)started. */
export type LaunchMode = { kind: "new" } | { kind: "resume"; sessionId: string } | { kind: "fork"; sessionId: string };

export interface LaunchSpec {
  cwd: string;
  env: Env;
  cmd: readonly string[];
}

/** Backs the HTTP routes, the CLI and (later) MCP tools. Publishes events for every change. */
export interface ThreadService {
  /** Register a git repository (idempotent by repoPath: `created` false returns the existing project). */
  createProject(req: CreateProjectRequest): Promise<CreateProjectResponse & { created: boolean }>;
  createThread(req: CreateThreadRequest): Promise<CreateThreadResponse>;
  forkThread(threadId: string, req: ForkThreadRequest): Promise<ForkThreadResponse>;
  sendPrompt(threadId: string, req: PromptRequest): Promise<void>;
  /**
   * Without force, an unmerged branch or a dirty worktree throws CcxError("branch_unmerged") and
   * nothing changes.
   */
  deleteThread(threadId: string, opts: { force: boolean }): Promise<DeleteThreadResponse>;
  renameThread(threadId: string, title: string): Thread;
  setStatusNote(threadId: string, note: string | null): Thread;
  /** PATCH /v1/threads/:id: title and/or statusNote (null clears it); one thread.updated event. */
  updateThread(threadId: string, req: UpdateThreadRequest): Thread;
  /**
   * SessionStart: record the session and make it the thread's activeSessionId (SPEC §4.6).
   * TODO(M0): ADR 0001 D4/D9 (pending fork ids, /branch, compact boundaries, transcript lookup D2).
   */
  sessionStarted(session: Session): Thread;
  setStatus(threadId: string, status: ThreadStatus): Thread;
  /** Make sure the thread's window runs claude (lazy resume after recovery). TODO(M0). */
  openThread(threadId: string): Promise<void>;
  snapshot(): StateSnapshot;
}

/** POST /v1/hooks. TODO(M0): concrete payload parsing per hook. */
export interface HookIngest {
  ingest(req: HookIngestRequest): Promise<HookIngestResponse>;
}

/** Permission hook flow: block the hook until an app decides or the timeout expires. TODO(M0). */
export interface PermissionBroker {
  /** Resolves when decided; "expired" on timeout (Claude Code then falls back to its TUI prompt). */
  request(permission: PermissionRequest, timeoutMs: number): Promise<"allow" | "deny" | "expired">;
  decide(permissionId: string, req: PermissionDecisionRequest): PermissionRequest;
}

export interface RecoveryReport {
  /** Threads whose window was missing and recreated (idle until opened, unless pinned). */
  windowsRecreated: string[];
  /** Threads whose claude process was started immediately (pinned). */
  resumed: string[];
  agentsInterrupted: number;
  /** tmux windows with no matching thread (left alone, reported only). */
  orphanWindows: string[];
}

/** Start-up reconciliation of SQLite with live tmux (SPEC §4.6). TODO(M0): lazy resume mechanism. */
export interface Recovery {
  reconcile(): Promise<RecoveryReport>;
}

/** Watches ~/.claude/projects/**.jsonl (SPEC §4.3). TODO(M0): layout, parsing, fork detection. */
export interface TranscriptTailer {
  start(): Promise<void>;
  stop(): Promise<void>;
}
