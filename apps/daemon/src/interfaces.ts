/**
 * Daemon module contracts. Implementations live in the sibling folders (store/, tmux/, git/, ...);
 * everything else depends only on these interfaces so modules can be built and tested in isolation.
 *
 * Conventions:
 * - Timestamps are Unix epoch milliseconds (Clock.now()).
 * - Store methods are synchronous (bun:sqlite); everything that shells out is async.
 * - Failures surface as CcxError (src/errors.ts) so the server can map them to ErrorResponse.
 * - `Dn`, `Qn`, `Sn` cite docs/adr/0001-poc.md, `Hn`/`Cn` and "0002 Dn" cite docs/adr/0002-security.md;
 *   docs/adr/DECISIONS-2026-12-13.md wins over both. docs/architecture/daemon.md maps every decision
 *   to the module that owns it.
 */
import type {
  AdoptCheckResponse,
  Agent,
  AgentInfo,
  AgentKind,
  AgentStatus,
  AgentWorkflow,
  AuxTerminal,
  ClaudeModel,
  CreateGroupRequest,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteGroupResponse,
  DeleteProjectResponse,
  DeleteThreadResponse,
  Event,
  EventOf,
  EventPayload,
  EventType,
  ForkThreadRequest,
  ForkThreadResponse,
  HandoffPreview,
  HandoffRequest,
  HookIngestRequest,
  HookIngestResponse,
  LastExit,
  ListBranchesResponse,
  ListGroupsResponse,
  ListWorktreesResponse,
  MoveWorktreeResponse,
  OpenElsewhere,
  PendingInput,
  PermissionDecidedBy,
  PermissionDecisionRequest,
  PermissionHookOutput,
  PermissionRequest,
  PermissionStatus,
  ProcessIdentity,
  Project,
  ProjectDeletePreview,
  ProjectKind,
  PromptRequest,
  PromptResponse,
  Session,
  SessionLineageVia,
  SetModelResponse,
  StateSnapshot,
  Statusline,
  Thread,
  ThreadDeletePreview,
  ThreadGroup,
  ThreadGroupColor,
  ThreadHandoff,
  ThreadIcon,
  ThreadIconSetBy,
  ThreadStatus,
  ThreadUnread,
  TitleSource,
  TranscriptMessage,
  TranscriptPage,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UpdateThreadRequest,
} from "@ccx/protocol";
import type { ModelChoice } from "./tmux/inject";

// ---------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------

export interface Clock {
  /** Unix epoch milliseconds. */
  now(): number;
}

/** Daemon-assigned id kinds. Session ids and agent ids (tool_use_id) come from Claude Code. */
export type IdKind = "project" | "thread" | "permission" | "device" | "group" | "terminal" | "job";

export interface IdProvider {
  /**
   * `prj_` / `thr_` / `prm_` + 26-char lowercase ULID. Lexicographically sortable by creation time,
   * monotonic within a process, and safe as a tmux window name (no `:` or `.`).
   * Permission ids must carry ≥ 128 random bits (0002 D15): the permissions track mints them with
   * crypto.getRandomValues, not with this provider's ULID.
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
  kind?: ProjectKind;
  name?: string;
  pinned?: boolean;
}

/** Fields a group update may change (`order` is changed with Store.reorderGroups). */
export interface GroupPatch {
  name?: string;
  color?: ThreadGroupColor;
  collapsed?: boolean;
}

/** Fields a thread update may change. `null` clears an optional field. */
/** Internal ownership details of a thread row (not in the protocol Thread). */
export interface ThreadRecordExtras {
  /** Commit the ccx branch was created at (Thread.ownsBranch threads). */
  ownedBranchOrigin?: string;
}

/** The branch ccx created for a thread (store migration 13). */
export interface BranchRecord {
  /** Current name (renames inside the thread's worktree keep it). */
  branch: string;
  /** Commit it was created at; absent for rows from before the record existed. */
  origin?: string;
}

/** What is no activity (title, pin, icon, ports, tmux ids, …: QUIET_THREAD_KEYS in store/sqlite.ts) keeps updatedAt. */
export interface ThreadPatch {
  /** Only with a project the caller checked (plain terminals; the group must change with it). */
  projectId?: string;
  groupId?: null;
  title?: string;
  status?: ThreadStatus;
  statusNote?: string | null;
  activeSessionId?: string | null;
  /** D4: preassigned `--session-id` of an app/MCP fork until SessionStart(fork) confirms it. */
  pendingSessionId?: string | null;
  /** Q2: re-parent (e.g. a tailer-discovered `/fork` session once its parent is known). */
  parentThreadId?: string | null;
  forkPointMessageUuid?: string | null;
  forkPointMessageIndex?: number | null;
  pinned?: boolean;
  /** ADR 0003: directory claude runs in. */
  cwd?: string;
  worktreePath?: string;
  branch?: string;
  /** D27: `#{window_id}` / `#{pane_id}` of the thread's window. */
  tmuxWindowId?: string | null;
  tmuxPaneId?: string | null;
  /** D28: exit status while status is `exited`. */
  exitCode?: number | null;
  /** D18/Q9: last `permission_mode` reported by a hook. */
  permissionMode?: string | null;
  /** D30/Q12: trust dialog on screen. */
  awaitingTrust?: boolean;
  /** "Move into ccx": an outside session becomes a managed thread with its own window. */
  unmanaged?: boolean;
  tmuxWindow?: string;
  /** `terminal` threads: a claude started in the shell is running. */
  claudeRunning?: boolean;
  /** The session also runs in a terminal outside ccx (threads/elsewhere.ts); null clears. */
  openElsewhere?: OpenElsewhere | null;
  /** The user moved the thread to the top level: auto-detection never nests it again. */
  userDetached?: boolean;
  /** ccx created the thread's worktree / branch (deletion may remove only those); handed over on delete. */
  ownsWorktree?: boolean;
  ownsBranch?: boolean;
  /**
   * The branch ccx created for the thread, by its current name (a rename inside its worktree moves it); null drops
   * the record. Thread.ownsBranch is true only while this branch is the one checked out (Thread.branch).
   */
  ownedBranch?: string | null;
  /** Commit the owned branch was created at (rename evidence when the reflog is off). */
  ownedBranchOrigin?: string | null;
  /** What ended last (shell or claude); null clears it (it started again). */
  lastExit?: LastExit | null;
  /** Where the title comes from (automatic titles never replace a `user` one). */
  titleSource?: TitleSource;
  /** Listening ports of its main pane and child terminals (terminals/monitor.ts); null / [] clears. */
  ports?: readonly number[] | null;
  /** A dialog only the terminal can answer (threads/needs-input.ts); null clears. */
  pendingInput?: PendingInput | null;
  /** The chosen icon; null: the apps derive one. */
  icon?: ThreadIcon | null;
  /** What finished and was not read yet; null: read. */
  unread?: ThreadUnread | null;
  /** The coding agent in its terminal (a handoff changes it, together with activeSessionId). */
  agent?: string;
  /** The last handoff; null: none. */
  handoff?: ThreadHandoff | null;
}

/** Where a session got its work from (the store's own record; clients get Session.handoffFrom). */
export interface SessionHandoff {
  fromSessionId: string;
  /** When it was handed over (epoch ms): what came later is news to the agent that gave it away. */
  at: number;
  /** Commit checked out then; absent outside a git repository. */
  head?: string;
}

/** Fields a child terminal update may change. `null` clears an optional field. */
export interface TerminalPatch {
  title?: string;
  userTitle?: boolean;
  command?: string | null;
  ports?: readonly number[];
  exited?: boolean;
  lastExit?: LastExit | null;
}

export interface ThreadFilter {
  projectId?: string;
  parentThreadId?: string;
  status?: readonly ThreadStatus[];
  /** D8 fallback: thread whose window has this `TMUX_PANE`. */
  tmuxPaneId?: string;
  /** D4: thread waiting for this preassigned fork session id. */
  pendingSessionId?: string;
  unmanaged?: boolean;
}

/** Fields a session update may change. `null` clears an optional field. */
export interface SessionPatch {
  /** D2: set once glob(~/.claude/projects/*\/<id>.jsonl) finds exactly one file. */
  transcriptPath?: string;
  cwd?: string;
  /** D5/D6 lineage. */
  parentSessionId?: string | null;
  parentVia?: SessionLineageVia | null;
  parentCandidates?: readonly string[] | null;
  forkPointMessageUuid?: string | null;
  /** SessionEnd. */
  endedAt?: number | null;
  endReason?: string | null;
  handoff?: SessionHandoff | null;
}

export interface SessionFilter {
  threadId?: string;
  parentSessionId?: string;
  /** true = not ended (no endedAt); false = ended. */
  open?: boolean;
}

export interface AgentFilter {
  threadId?: string;
  sessionId?: string;
  status?: readonly AgentStatus[];
  kind?: AgentKind;
  /** SubagentStart / SubagentStop / meta.json carry agent_id only (D19). */
  agentId?: string;
  /** `<task-notification>` `<task-id>` of a shell (D20). */
  backgroundTaskId?: string;
}

/** Fields an agent update may change. `null` clears an optional field. */
export interface AgentPatch {
  status?: AgentStatus;
  /** null reopens (an agent resumed by a later SubagentStart, D20). */
  endedAt?: number | null;
  label?: string;
  transcriptPath?: string | null;
  agentId?: string | null;
  backgroundTaskId?: string | null;
  parentAgentId?: string | null;
  agentType?: string | null;
  outputPath?: string | null;
  summary?: string | null;
  exitCode?: number | null;
  workflow?: AgentWorkflow | null;
  doing?: string | null;
  /** SubagentStop "turn ended" marker (Q3); null clears it on SubagentStart. */
  turnEndedAt?: number | null;
}

export interface PermissionFilter {
  threadId?: string;
  sessionId?: string;
  status?: readonly PermissionStatus[];
  /** Only records with expiresAt ≤ this (expiry sweep). */
  expiresBefore?: number;
}

/** Fields a permission update may change outside the one-shot settle path. */
export interface PermissionPatch {
  status?: PermissionStatus;
  resolvedAt?: number;
  decidedBy?: PermissionDecidedBy;
  message?: string;
  /** D17 correlation. */
  toolUseId?: string;
}

/** ADR 0003: which thread a lane (worktree path) is attributed to. Sticky; cascades away with the thread. */
export interface LaneOwner {
  worktreePath: string;
  threadId: string;
}

/** Terminal transition of a pending permission (0002 D15 compare-and-swap). */
export interface PermissionSettle {
  status: Exclude<PermissionStatus, "pending">;
  decidedBy: PermissionDecidedBy;
  message?: string;
}

/** What a decision must match; omitted fields are not checked (expiry/cancel paths). */
export interface PermissionGuard {
  threadId?: string;
  inputDigest?: string;
  /** Records with expiresAt ≤ now are not decidable (`expired`), except by an `expired` settle. */
  now: number;
}

export type PermissionSettleResult =
  | { ok: true; permission: PermissionRequest }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "mismatch" | "not_pending" | "expired"; permission: PermissionRequest };

/**
 * Persistence contract.
 * - get* returns undefined when absent; update* throws CcxError("not_found").
 * - insert* throws CcxError("conflict") on a duplicate id (and duplicate Project.repoPath).
 * - Thread.sessionIds is derived from Session rows (ordered by startedAt, then id); insertThread
 *   ignores the field and updateThread cannot set it. updateThread sets updatedAt = clock.now(),
 *   except for a patch of only quiet fields (see ThreadPatch).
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

  /** `record`: internal ownership details stored with the row (not part of Thread). */
  insertThread(thread: Thread, record?: ThreadRecordExtras): Thread;
  /** The branch ccx created for the thread (current name, creation commit); undefined when it owns none. */
  getBranchRecord(threadId: string): BranchRecord | undefined;
  getThread(id: string): Thread | undefined;
  listThreads(filter?: ThreadFilter): Thread[];
  /** Titles of a project's threads. */
  threadTitles(projectId: string): { id: string; title: string }[];
  updateThread(id: string, patch: ThreadPatch): Thread;
  deleteThread(id: string): boolean;

  /**
   * Insert or replace by id. Does not change Thread.activeSessionId (ThreadService does), nor the agent and handoff of
   * a session that exists. `handoffFrom` is not read: updateSession sets it with `handoff`.
   */
  upsertSession(session: Session): Session;
  getSession(id: string): Session | undefined;
  /** What was handed over to the session (Session.handoffFrom, with the time and commit); undefined when nothing was. */
  getSessionHandoff(id: string): SessionHandoff | undefined;
  listSessions(filter?: SessionFilter): Session[];
  updateSession(id: string, patch: SessionPatch): Session;
  /** The session's transcript has a user/assistant message (Thread.resumable); true when this call set it. */
  markSessionHasMessages(id: string): boolean;
  /** Its transcript is gone (Claude Code's cleanup): nothing left to resume; true when this call cleared it. */
  clearSessionHasMessages(id: string): boolean;

  /** The user deleted these sessions (with their thread): remembered durably, apart from transcripts. */
  dismissSessions(ids: readonly string[], at: number): void;
  /** When the user dismissed the session; undefined when never (or no longer). */
  sessionDismissedAt(id: string): number | undefined;
  /** New activity or an explicit import: the session may show up again. */
  undismissSession(id: string): void;

  upsertAgent(agent: Agent): Agent;
  getAgent(id: string): Agent | undefined;
  listAgents(filter?: AgentFilter): Agent[];
  updateAgent(id: string, patch: AgentPatch): Agent;
  /**
   * D21: every open (`starting` or `running`) agent matching `filter` (all when omitted) becomes
   * `interrupted` with endedAt; returns the changed rows.
   */
  markRunningAgentsInterrupted(endedAt: number, filter?: { threadId?: string; sessionId?: string }): Agent[];

  insertPermission(permission: PermissionRequest): PermissionRequest;
  getPermission(id: string): PermissionRequest | undefined;
  listPermissions(filter?: PermissionFilter): PermissionRequest[];
  /** The newest request of a thread with one of `status`, made at `since` or later. */
  latestPermission(threadId: string, status: readonly PermissionStatus[], since: number): PermissionRequest | undefined;
  updatePermission(id: string, patch: PermissionPatch): PermissionRequest;
  /**
   * One-shot transition out of `pending` in a single IMMEDIATE transaction
   * (`UPDATE … WHERE id = ? AND status = 'pending'`), with resolvedAt = guard.now.
   */
  settlePermission(id: string, settle: PermissionSettle, guard: PermissionGuard): PermissionSettleResult;

  /** One row per thread (latest sample wins). */
  upsertStatusline(statusline: Statusline): Statusline;
  getStatusline(threadId: string): Statusline | undefined;
  listStatuslines(): Statusline[];

  /**
   * Thread groups (one level per project). Store invariant: a thread's groupId is the group of the root of its tree
   * (insertThread under a parent takes the parent's group, whatever `thread.groupId` says; updateThread with a new
   * parentThreadId moves the thread and its descendants into the new parent's group).
   */
  insertGroup(group: ThreadGroup): ThreadGroup;
  getGroup(id: string): ThreadGroup | undefined;
  /** By project (creation order), then `order`. */
  listGroups(projectId?: string): ThreadGroup[];
  updateGroup(id: string, patch: GroupPatch): ThreadGroup;
  /** Rewrites `order` to the index in `ids` (the project's groups); returns the groups whose order changed. */
  reorderGroups(projectId: string, ids: readonly string[]): ThreadGroup[];
  /** Deletes the group; its threads become ungrouped (updatedAt bumped). Returns their ids; undefined when absent. */
  deleteGroup(id: string): string[] | undefined;
  /**
   * Put the whole tree of `threadId` (its root and every thread below the root) into `groupId` (null: ungrouped).
   * Returns the threads whose group changed (updatedAt bumped). CcxError("bad_request") for a group of another
   * project, "not_found" for an unknown thread or group.
   */
  setThreadGroup(threadId: string, groupId: string | null): Thread[];

  /** Child terminals (AuxTerminal). Deleting a thread deletes its rows (the caller kills the windows). */
  insertTerminal(terminal: AuxTerminal): AuxTerminal;
  getTerminal(id: string): AuxTerminal | undefined;
  /** Oldest first; all threads when `threadId` is omitted. */
  listTerminals(threadId?: string): AuxTerminal[];
  updateTerminal(id: string, patch: TerminalPatch): AuxTerminal;
  deleteTerminal(id: string): boolean;

  /** ADR 0003: attribute a lane to a thread unless it already has an owner; true when this call set it. */
  setLaneOwner(worktreePath: string, threadId: string, at: number): boolean;
  listLaneOwners(): LaneOwner[];
  /** The lane is gone from git: forget its owner. */
  deleteLaneOwner(worktreePath: string): boolean;

  /** Full state for GET /v1/state (without `lanes`: ThreadService adds them); pending permissions only. */
  snapshot(seq: number): StateSnapshot;
  /** Runs fn in a SQLite transaction (nested calls join the outer one). */
  transaction<T>(fn: () => T): T;
  close(): void;
}

// ---------------------------------------------------------------------------------------------
// tmux — dedicated server `tmux -L ccx`, session `ccx`, one window per thread (SPEC §4.1 as
// amended by DECISIONS/Q11). The user's default tmux server is never touched.
// ---------------------------------------------------------------------------------------------

/** `tmux -L` socket name used when CCX_TMUX_SOCKET is unset (Q11). Tests use `ccx-test-<pid>`. */
export const DEFAULT_TMUX_SOCKET = "ccx";
/** Grouped view session per attached client: `ccx-view-<clientId>` (D32, S11). */
export const TMUX_VIEW_SESSION_PREFIX = "ccx-view-";
/** `tmux wait-for` channel that releases a lazy placeholder: `ccx-open-<threadId>` (D29). */
export const TMUX_OPEN_CHANNEL_PREFIX = "ccx-open-";

export interface TmuxOptions {
  /**
   * `tmux -L <socket>`. Config resolves CCX_TMUX_SOCKET ?? DEFAULT_TMUX_SOCKET; undefined (the user's
   * default server) is legacy and must not be used in production after Q11.
   */
  socket?: string;
  /** Session name; production is always "ccx". */
  sessionName: string;
  /** tmux binary (default "tmux"). */
  tmuxBin?: string;
}

/** Placeholder window created with the session so it exists before any thread; never listed. */
export const TMUX_PLACEHOLDER_WINDOW = "_ccx";

export type Env = Readonly<Record<string, string>>;

/** What a ccx-created window runs (window option `@ccx_kind`): a thread's claude, or a lane shell (ADR 0003). */
export type CcxWindowKind = "thread" | "lane" | "aux";

export interface TmuxWindowInfo {
  name: string;
  /**
   * false for a window ccx did not create (e.g. a shell the user opened in session `ccx`): recovery, the pane
   * monitor, orphan reports and killWindow ignore it. Absent = unknown (adapters that only hold ccx windows).
   */
  managed?: boolean;
  /** `@ccx_kind` of a managed window (unmarked `thr_…` windows from older daemons count as `thread`). */
  ccxKind?: CcxWindowKind;
  index: number;
  /** true when the pane's process exited (windows keep remain-on-exit so they can be respawned). */
  paneDead: boolean;
  panePid?: number;
  /** Never use it to detect claude: a running claude reports its version string (D28). */
  currentCommand?: string;
  /**
   * The pane runs a legacy dormant placeholder (threads/launch.ts dormantCommand): its start command ends with the
   * exact placeholder arguments of this window (`ccx-dormant. <name>.`) AND it runs `sleep` now. Neither alone
   * counts (a user's `sleep` is not a placeholder; a claude prompt may mention the marker).
   */
  legacyDormant?: boolean;
  /** `#{window_id}` (e.g. `@3`). */
  windowId?: string;
  /** `#{pane_id}` (e.g. `%7`). */
  paneId?: string;
  /** `#{pane_dead_status}` when paneDead. */
  paneDeadStatus?: number;
  /** `#{pane_dead_signal}` when paneDead and a signal ended the process (`segv`, `term`; a number on some systems). */
  paneDeadSignal?: string;
}

export interface CaptureOptions {
  /** Lines of scrollback to include above the visible pane (default 0). */
  scrollback?: number;
  /** Keep ANSI escapes (capture-pane -e). Default false. */
  ansi?: boolean;
}

/** Window-level operations (implemented today by tmux/adapter.ts). */
export interface TmuxAdapter {
  readonly sessionName: string;
  /** true when a tmux server answers on the configured socket. */
  serverRunning(): Promise<boolean>;
  /** Start the server/session (detached, with TMUX_PLACEHOLDER_WINDOW) if missing. Idempotent. */
  ensureSession(): Promise<void>;
  /**
   * Create a detached window `name` in the session running argv `cmd` (exec'd directly, no shell)
   * in `cwd` with extra `env` (tmux -e). Throws CcxError("conflict") if the window already exists.
   * D27: callers put CCX_* env in the command itself (`env K=V … claude`) so respawns keep it.
   */
  newWindow(
    name: string,
    cwd: string,
    env: Env,
    cmd: readonly string[],
    opts?: { kind?: CcxWindowKind },
  ): Promise<void>;
  /** Replace the window's process (respawn-window -k) — used for lazy resume. */
  respawn(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void>;
  /** false if the window did not exist or is not a ccx window (user windows are never killed). */
  killWindow(name: string): Promise<boolean>;
  /** Windows of the session, excluding the placeholder. Empty if the server/session is gone. */
  listWindows(): Promise<TmuxWindowInfo[]>;
  hasWindow(name: string): Promise<boolean>;
  /** tmux key names (e.g. "Enter", "C-c", "Escape"); never literal user text. */
  sendKeys(name: string, keys: readonly string[]): Promise<void>;
  /**
   * Paste literal text via a tmux buffer (bracketed paste), then Enter when submit (default true).
   * Control characters other than tab/newline/CR are dropped (no escape sequences reach the TUI).
   * D25: ThreadService gates on hook state and screen (ScreenInspector) before calling it.
   */
  paste(name: string, text: string, opts?: { submit?: boolean }): Promise<void>;
  capture(name: string, opts?: CaptureOptions): Promise<string>;
}

export interface TmuxPaneRef {
  windowId: string;
  paneId: string;
}

/** Server-wide setup applied once per daemon start on the ccx socket (D27, D29.5). */
export interface TmuxServerConfig {
  /**
   * tmux command run by the global `pane-died` hook (via `run-shell -b`), with tmux formats such as
   * `#{window_name}`, `#{pane_id}`, `#{pane_dead_status}` expanded by tmux. It must reach the daemon
   * without the token in argv (0002 D9), e.g. a ccx helper that reads $CCX_HOME/token itself.
   */
  paneDiedCommand: string;
}

/** A window whose claude starts only when released (D29.2). */
export interface LazyWindowSpec {
  /** Window name (= thread id). */
  name: string;
  cwd: string;
  /** What the placeholder execs once `wait-for ccx-open-<name>` returns (env inside cmd, D27). */
  launch: LaunchSpec;
  /** One line shown while waiting (default: "waiting for tab to open"). */
  message?: string;
}

/**
 * Server/pane-level control on the dedicated socket (tmux track). Never call these on a socket that
 * is not CCX_TMUX_SOCKET ?? DEFAULT_TMUX_SOCKET; tests use `ccx-test-<pid>`.
 */
export interface TmuxServerControl {
  /**
   * Idempotent: `remain-on-exit on`, `focus-events on`, `pane-died` → config.paneDiedCommand, and
   * `session-window-changed` + `client-attached` → `wait-for -S ccx-open-#{window_name}` (D29.5).
   * The server env has CLAUDECODE, the other parent-session markers (tmux/env.ts) and ORCA_* removed (D27);
   * backend settings (CLAUDE_CODE_USE_BEDROCK, ANTHROPIC_*, …) are kept. Copy mode is a scrolled-back view only:
   * a key typed in it leaves it and reaches the program (tmux/server.ts copyModeArgs).
   */
  configureServer(config: TmuxServerConfig): Promise<void>;
  /** `#{window_id}`/`#{pane_id}` of window `name`; undefined if it does not exist. */
  paneRef(name: string): Promise<TmuxPaneRef | undefined>;
  /** D29.2: new window running the `ccx-lazy` placeholder. Throws CcxError("conflict") if it exists. */
  newLazyWindow(spec: LazyWindowSpec): Promise<TmuxPaneRef>;
  /**
   * D29.4: `wait-for -S ccx-open-<name>`, at most once per open (a second unconsumed signal would
   * release the next placeholder for that name). Never `select-window` a lazy window as a side effect.
   */
  release(name: string): Promise<void>;
  /** Hold (true) or free a window's lazy placeholder: a held one is never released (Thread.openElsewhere). */
  setHold?(name: string, held: boolean): Promise<void>;
  /** D28: respawn a pane by id (`respawn-pane`, `-k` when kill is true for a live pane). */
  respawnPane(paneId: string, launch: LaunchSpec, opts?: { kill?: boolean }): Promise<void>;
  /**
   * What runs in the pane of window `name` is hung up on (`respawn-pane -k`), and a held placeholder of `launch` is
   * there instead: nothing starts it until setHold(name, false), and the next respawnPane replaces it.
   */
  parkPane(name: string, paneId: string, launch: LaunchSpec, message: string): Promise<void>;
  /** capture-pane by pane id (D25.2 / D30 screen gates). */
  capturePane(paneId: string, opts?: CaptureOptions): Promise<string>;
  /**
   * D25.3: `load-buffer -b ccx-<uuid>` + `paste-buffer -p -d -b ccx-<uuid> -t <pane>`; no Enter. `guard` runs
   * between the two, immediately before the text reaches the pane: false → the buffer is dropped, nothing is
   * pasted, CcxError("conflict").
   */
  pasteBracketed(paneId: string, text: string, opts?: { guard?: () => Promise<boolean> }): Promise<void>;
  /** tmux key names to a pane by id (Enter after the D25.4 re-check, trust answer keys). */
  sendKeysToPane(paneId: string, keys: readonly string[]): Promise<void>;
}

/** Grouped view sessions, one per attached client (desktop pane, iOS SSH, `ccx attach`; D32, S11). */
export interface TmuxViewSessions {
  /**
   * `new-session -d -t ccx -s ccx-view-<clientId>` + `select-window -t <view>:<threadName>`; returns the
   * view session name. Selecting a lazy window releases it through the session-window-changed hook.
   */
  createView(clientId: string, threadName: string): Promise<string>;
  /** `set-option -t <view> destroy-unattached on`, only after the client attached (else tmux kills it at once). */
  markAttached(view: string): Promise<void>;
  /** Tab switch inside a view session. */
  selectWindow(view: string, threadName: string): Promise<void>;
  killView(view: string): Promise<boolean>;
  listViews(): Promise<string[]>;
  /**
   * argv that attaches a client to `view`: `[tmux, -L, <socket>, attach-session, -t, <view>]`. `ignoreSize`: the client
   * never changes the size of the windows it shows (`-f ignore-size`; a phone watching a Mac's terminal).
   */
  attachArgv(view: string, opts?: { ignoreSize?: boolean }): readonly string[];
  /** Switch the `ignore-size` flag of the client(s) attached to `view` (size control handed over). */
  setIgnoreSize?(view: string, ignore: boolean): Promise<void>;
  /** Wheel reports from `view`'s client scroll the history one line each (default: five). */
  setLineScroll?(view: string): Promise<void>;
}

/** Everything the tmux track implements on the dedicated server. */
export interface TmuxServer extends TmuxAdapter, TmuxServerControl, TmuxViewSessions {}

/** D25.2 / D30: what the TUI shows right now, from capture-pane. */
export type ScreenState =
  /** Input prompt with an empty `❯` line: safe to paste. */
  | "ready"
  /** Permission or other dialog (`Do you want to proceed?`, `esc to cancel`, `tab to amend`, …). */
  | "dialog"
  /** Folder-trust dialog (`trust this folder`). */
  | "trust"
  /** The input line already has text. */
  | "input_pending"
  /** Claude is working (`esc to interrupt`) and its input line is empty: a prompt would be queued. */
  | "busy"
  /** One of Claude Code's own panels or pickers (/cost, /model, …) in place of the input box: Esc only closes it. */
  | "panel"
  | "unknown";

export interface ScreenInspector {
  inspect(paneId: string): Promise<ScreenState>;
}

// ---------------------------------------------------------------------------------------------
// PTY bridge — macOS / iOS (SwiftTerm) ⇄ WS /v1/threads/:id/pty (or /v1/lanes/:id/pty) ⇄ `tmux attach` of a grouped
// view session (D31, D32)
// ---------------------------------------------------------------------------------------------

export interface PtySize {
  cols: number;
  rows: number;
}

/**
 * `primary`: the client's size sets the window size (desktop). `viewer`: it never resizes the window (tmux
 * `ignore-size`); it sees the primary's size and pans/scales (phone).
 */
export type PtyRole = "primary" | "viewer";

/** One attached terminal pane (one WS connection). */
export interface PtySession {
  readonly id: string;
  /** `ccx-view-<id>`. */
  readonly viewSession: string;
  readonly threadId: string;
  /** Whether this client sets the window size. */
  readonly role: PtyRole;
  /** Last size the client reported. */
  readonly size: PtySize;
  /** One line of history per wheel report, as the client asked. */
  readonly lineScroll?: boolean;
  /** Hand size control to (primary) or take it from (viewer) this client. */
  setRole(role: PtyRole): Promise<void>;
  /** Raw input bytes from the client. */
  write(data: Uint8Array | string): void;
  /**
   * The client is behind: its terminal stops producing output until `hold(false)`. What was read already still comes.
   * Only this client's terminal: every session has its own view and tty.
   */
  hold(on: boolean): void;
  /** proc.terminal.resize. */
  resize(size: PtySize): void;
  /** Switch the view session to another thread's window (tab switch). */
  select(threadId: string): Promise<void>;
  /** Detach and kill the view session. Idempotent. */
  close(): Promise<void>;
  /** Resolves with the attach client's exit code when it ends. */
  readonly exited: Promise<number | null>;
}

/**
 * `Bun.spawn(tmux attach-session -t <view>, { terminal: { cols, rows, data } })` with `TMUX=""`,
 * `TERM=xterm-256color`; no native addon (fallback bun-pty, never node-pty). Served on the loopback and the
 * Tailscale listener (DECISIONS-2026-12-13 "PTY over Tailscale"). A lane id (ADR 0003) targets a lane shell.
 */
export interface PtyBridge {
  open(
    threadId: string,
    size: PtySize,
    onData: (chunk: Uint8Array) => void,
    opts?: { role?: PtyRole; lineScroll?: boolean; noOpen?: boolean },
  ): Promise<PtySession>;
  /** Daemon shutdown: close every session (tmux and claude keep running). */
  closeAll(): Promise<void>;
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
   * otherwise checks out the existing branch. Throws CcxError("conflict") if path or branch exists, or (existing
   * branch) when it is checked out in another worktree. `track`: baseRef names a remote-tracking branch
   * (`origin/x`) and the new local branch follows it (`--track`).
   */
  add(
    repo: string,
    branch: string,
    path: string,
    opts?: { baseRef?: string; createBranch?: boolean; track?: boolean },
  ): Promise<void>;
  /** `git worktree move`: a linked worktree to a new (absent) path. Never the main worktree. */
  move(repo: string, from: string, to: string): Promise<void>;
  /** `git worktree remove` (+ prune). force discards local changes. */
  remove(repo: string, path: string, opts?: { force?: boolean; submodules?: boolean }): Promise<void>;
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

/**
 * How a thread's claude process is (re)started. D1: resume runs in the thread's own worktree.
 * D4: app/MCP forks always pass `newSessionId` (fresh crypto.randomUUID(), `--session-id`), stored as
 * Thread.pendingSessionId before launch; recovery re-runs the same fork launch while the file is missing.
 * A `new` one has it only when Claude takes over a thread (handoff/service.ts). Codex always chooses its own.
 */
export type LaunchMode =
  | { kind: "new"; newSessionId?: string }
  | { kind: "resume"; sessionId: string }
  | { kind: "fork"; sessionId: string; newSessionId?: string };

export interface LaunchSpec {
  cwd: string;
  /** D27: also spelled into cmd as `env CCX_THREAD_ID=… CCX_DAEMON_URL=… CCX_HOME=…` (never the token). */
  env: Env;
  cmd: readonly string[];
  /** A prompt too long for the command line (threads/launch.ts): cmd reads and deletes it, else dropPromptFile. */
  promptFile?: string;
}

/** Who asked for a new thread: absent = the user (CLI, desktop, iOS); `spawnedBy` = an MCP call from that thread. */
export interface SpawnOrigin {
  spawnedBy?: string;
}

/** Backs the HTTP routes, the CLI and the MCP tools. Publishes events for every change. */
/** DELETE /v1/threads/:id choices (DeleteThreadRequest); `force` (legacy) sets all three. */
export interface DeleteThreadChoices {
  force: boolean;
  /** Workspace threads: lanes attributed to the thread to remove, and those whose branch goes too. */
  removeLanes?: readonly string[];
  deleteLaneBranches?: readonly string[];
  removeWorktree?: boolean;
  deleteBranch?: boolean;
  discardChanges?: boolean;
  /** The branch tip the user confirmed (DeleteBranchPlan.commit): needed to delete a branch that is not merged. */
  branchTip?: string;
}

export interface ThreadService {
  /** Register a folder (idempotent by repoPath: `created` false returns the existing project). */
  createProject(req: CreateProjectRequest): Promise<CreateProjectResponse & { created: boolean }>;
  /** `origin.spawnedBy`: the calling thread of an MCP spawn (ADR 0002 D17 caps apply; see threads/mcp-caps.ts). */
  createThread(req: CreateThreadRequest, origin?: SpawnOrigin): Promise<CreateThreadResponse>;
  /** D4 fork with a preassigned session id (pendingSessionId). */
  forkThread(threadId: string, req: ForkThreadRequest, origin?: SpawnOrigin): Promise<ForkThreadResponse>;
  /**
   * D25/D26/Q10: gated injection. Throws CcxError("conflict") while the thread is not idle, a
   * permission is pending, or the screen shows a dialog. `whileWorking` lets a working thread take it: queued by
   * Claude Code, or read at once after the turn is interrupted. A dormant/exited thread is started with the
   * prompt as claude's argument (`launched`). Returning nothing means `submitted` (legacy).
   * `keepBox`: refused (conflict) while there is unsent text in the input box, which is otherwise stashed meanwhile.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: current implementations resolve void (= submitted).
  sendPrompt(threadId: string, req: PromptRequest, opts?: { keepBox?: boolean }): Promise<PromptResponse | void>;
  /**
   * POST /v1/threads/:id/interrupt: Esc to a working claude. A no-op when nothing runs; CcxError("conflict") while a
   * dialog or permission request is open (Esc would answer it).
   */
  interruptThread(threadId: string): Promise<void>;
  /** POST /v1/threads/:id/view-agent: the terminal shows that running subagent, or (absent) Claude itself. */
  viewAgent(threadId: string, agentId?: string): Promise<void>;
  /** GET /v1/models?threadId=: those of another agent than Claude while it runs; undefined: the thread is Claude's. */
  agentModels?(threadId: string): Promise<ClaudeModel[] | undefined>;
  /** POST /v1/threads/:id/model of such a thread; false: it is Claude's, and nothing was done. */
  setAgentModel?(threadId: string, wanted: { model?: string; effort?: string }): Promise<boolean>;
  /** POST /v1/threads/:id/model: model and effort of a running claude, for its session only (tmux/inject.ts). */
  chooseModel(threadId: string, choice: ModelChoice): Promise<SetModelResponse>;
  /**
   * DELETE /v1/threads/:id with the user's choices (absent = defaults: an owned clean worktree is removed, an owned
   * merged branch deleted; threads/delete-plan.ts). Removing a dirty worktree without discardChanges throws
   * CcxError("worktree_dirty"); asking to remove what ccx did not create, "bad_request". `force`: all choices true.
   */
  deleteThread(threadId: string, opts: DeleteThreadChoices): Promise<DeleteThreadResponse>;
  renameThread(threadId: string, title: string): Thread;
  setStatusNote(threadId: string, note: string | null): Thread;
  /**
   * PATCH /v1/threads/:id: title, statusNote (null clears it), pinned, done (Q8: `done` is user-set
   * only; done=false recomputes idle/exited/dormant), parentThreadId, groupId (the whole tree of the thread's root;
   * null ungroups), icon (`by` says who chose it; Claude never replaces the user's choice, the rest of the request
   * still applies). One thread.updated event, plus one for every other thread whose group changed.
   */
  updateThread(threadId: string, req: UpdateThreadRequest, by?: ThreadIconSetBy): Thread;
  /**
   * SessionStart (D9): record the session and make it the thread's activeSessionId (SPEC §4.6);
   * `fork` with id == pendingSessionId confirms an app/MCP fork (clears pendingSessionId).
   */
  sessionStarted(session: Session): Thread;
  setStatus(threadId: string, status: ThreadStatus): Thread;
  /**
   * POST /v1/threads/:id/open (tab opened): release a lazy window once (D29.4), restart an exited
   * claude with `--resume <activeSessionId>`, or re-run a pending fork (D4.5). No-op when running.
   */
  openThread(threadId: string): Promise<void>;
  /**
   * POST /v1/threads/:id/trust (Q12): the human chose "trust" in the app. Verifies the trust dialog
   * is on screen (else CcxError("conflict")) and answers it; never called automatically.
   * Optional until implemented: the server answers 501 when absent.
   */
  trustThread?(threadId: string): Promise<void>;
  /**
   * POST /v1/threads/:id/adopt ("Move into ccx"): resume an outside (unmanaged) session in a ccx tmux window, in
   * the folder it ran in, no worktree. CcxError("conflict") while a second writer is possible (threads/adopt.ts): a
   * claude in that folder writing this session, or one whose session cannot be told unless `confirm`ed (or `force`),
   * or the transcript written in the last few seconds. Re-checked immediately before launching.
   */
  adoptThread?(
    threadId: string,
    opts?: { force?: boolean; skipQuietCheck?: boolean; confirm?: readonly ProcessIdentity[] },
  ): Promise<Thread>;
  /** GET /v1/threads/:id/adopt: what moving it would do now (writers in the folder); changes nothing. */
  checkAdopt?(threadId: string): Promise<AdoptCheckResponse>;
  /** PATCH /v1/projects/:id: rename (display name only) / pin. One project.updated event. */
  updateProject?(projectId: string, req: UpdateProjectRequest): Project;
  /**
   * DELETE /v1/projects/:id. Without force a project with threads throws CcxError("conflict"). With force every
   * thread is deleted (children first) like deleteThread, except that a ccx worktree with uncommitted or unmerged
   * work is kept on disk instead of refusing. Never touches the project folder. Publishes project.deleted last.
   */
  /** `onProgress`: one step per thread (jobs/service.ts). */
  deleteProject?(
    projectId: string,
    opts: { force: boolean; onProgress?: (p: { done: number; total: number; current?: string }) => void },
  ): Promise<DeleteProjectResponse>;
  /** UserPromptSubmit with a real prompt: the first one titles a thread that still has its placeholder. */
  promptSubmitted?(threadId: string, prompt: string): void;
  /** GET /v1/threads/:id/delete-preview: exactly what deleteThread(opts) would do now; changes nothing. */
  previewDeleteThread?(threadId: string, opts: DeleteThreadChoices): Promise<ThreadDeletePreview>;
  /** GET /v1/projects/:id/branches (docs/api-changes-2026-12.md "Branches"). */
  listProjectBranches?(
    projectId: string,
    query: { q?: string; title?: string; limit?: number },
  ): Promise<ListBranchesResponse>;
  /** GET /v1/projects/:id/worktrees. */
  listProjectWorktrees?(projectId: string): Promise<ListWorktreesResponse>;
  /** POST /v1/threads/:id/rename-branch: `git branch -m` in the thread's own worktree. */
  renameBranch?(threadId: string, name: string): Promise<Thread>;
  /** POST /v1/threads/:id/move-worktree: rename the worktree folder while nothing runs in it. */
  moveWorktree?(threadId: string, name?: string): Promise<MoveWorktreeResponse>;
  /** GET /v1/projects/:id/delete-preview: exactly what deleteProject(force: true) would do now. */
  previewDeleteProject?(projectId: string): Promise<ProjectDeletePreview>;
  /** GET /v1/projects/:id/groups. */
  listGroups?(projectId: string): ListGroupsResponse;
  /** POST /v1/projects/:id/groups: the group goes last. One group.created event. */
  createGroup?(projectId: string, req: CreateGroupRequest): ThreadGroup;
  /** PATCH /v1/groups/:id: rename, recolor, move (`order`), collapse. group.updated for each group that changed. */
  updateGroup?(groupId: string, req: UpdateGroupRequest): ThreadGroup;
  /** DELETE /v1/groups/:id: its threads become ungrouped (thread.updated each), then group.deleted. */
  deleteGroup?(groupId: string): DeleteGroupResponse;
  snapshot(): StateSnapshot;
}

/** The coding agents this Mac knows (GET /v1/agents, StateSnapshot.availableAgents). */
export interface AvailableAgents {
  /** As last looked up: a snapshot does not wait for a process. */
  current(): AgentInfo[];
  /** Looked up again now. */
  refresh(): Promise<AgentInfo[]>;
}

/**
 * Another agent goes on with a thread's work, in the same tab and folder. For the user only: the server refuses calls
 * from an agent's own tools. Refusals are CcxError("conflict") with a sentence to show.
 */
export interface HandoffService {
  /** GET /v1/threads/:id/handoff: what would be sent. Changes nothing. */
  preview(threadId: string, to: string): Promise<HandoffPreview>;
  /** POST /v1/threads/:id/handoff. A thread that is already with `req.to` is answered as it is. */
  start(threadId: string, req: HandoffRequest): Promise<Thread>;
  /** POST /v1/threads/:id/handoff/undo: back to the agent and session of Thread.handoff. Deletes no session. */
  undo(threadId: string): Promise<Thread>;
}

// ---------------------------------------------------------------------------------------------
// Hooks — POST /v1/hooks and /v1/hooks/:event (SPEC §4.2 as amended, ADR 0001 §3.4)
// ---------------------------------------------------------------------------------------------

/** Per-request context the server adds to a hook. */
export interface HookContext {
  receivedAt: number;
  /** Whose event it is (Thread.agent). Absent: Claude Code's, whose hooks are the only ones that come over HTTP. */
  agent?: string;
  /**
   * Aborted when the hook's HTTP connection closes. For PermissionRequest that means Claude Code
   * SIGTERMed the hook (terminal No/Esc, or its 600 s timeout): the request becomes `cancelled` (D16).
   */
  signal?: AbortSignal;
  /** How long its card can be answered. Default: as long as Claude Code's hook waits. */
  expiryMs?: number;
}

/**
 * Hook semantics:
 * - Thread mapping (D8): `threadId` (CCX_THREAD_ID), else `tmuxPane` → Thread.tmuxPaneId, else
 *   `claudePid`. No match → unmanaged (UnmanagedSessions), except PermissionRequest (Q6: no record,
 *   answer `{}` at once).
 * - Session binding (0002 D14 + S9): a different thread on SessionStart(resume) moves the session
 *   (audited); other events that disagree with the bound thread are rejected (409) and audited.
 * - Status (§3.4 table, Q4): UserPromptSubmit → working; PermissionRequest → needs_input (+ push);
 *   Notification(permission_prompt) → needs_input as backup only; PostToolUse / UserPromptSubmit /
 *   Stop or a permission hook disconnect leave needs_input; Stop → idle; SessionEnd → exited.
 *   `done` is never derived (Q8).
 * - SessionStart (D9): startup/clear/fork → append + activate; resume → activate; compact → no id
 *   change; unknown fork id → TUI /branch (Q2). transcript_path is trusted only if the file exists (D2).
 * - Agents (D19–D21): PreToolUse/PostToolUse/SubagentStart/SubagentStop/Stop feed AgentTracker.
 * - Permissions (D12–D17): PermissionRequest creates a record through PermissionBroker and holds the
 *   request open until awaitOutcome resolves; the response carries `hookOutput` (the raw route
 *   answers with the PermissionHookOutput itself). PreToolUse feeds D17 correlation; PostToolUse /
 *   later PreToolUse / Stop / UserPromptSubmit / SessionEnd cancel stale cards (D16).
 * - Stop: export last_assistant_message (0002 D21 path rules).
 * - Statusline: parse every field as optional, keep the last rate_limits (D35).
 */
export interface HookIngest {
  ingest(req: HookIngestRequest, ctx?: HookContext): Promise<HookIngestResponse>;
  /** The replies being written, whole as far as they were sent (`transcript.partial` with `whole`). */
  liveReplies?(): EventPayload<"transcript.partial">[];
}

/** Principle 4: sessions started outside ccx appear in the app as `unmanaged` threads. */
export interface UnmanagedSessionInfo {
  sessionId: string;
  cwd: string;
  transcriptPath?: string;
  /** ai-title / custom-title / session_name hint. */
  title?: string;
  at: number;
  /**
   * When the session last showed activity (a hook event, the transcript's last write). A session the user deleted
   * shows up again only with activity after the deletion; absent = no such evidence.
   */
  activityAt?: number;
}

export interface UnmanagedSessions {
  /**
   * Find or create the unmanaged thread for a session (project = registered project whose repoPath
   * or ccx worktree root contains cwd). undefined when no registered project matches (not shown).
   * Unmanaged threads get no tmux window, no prompts and no permission cards (Q6).
   */
  adopt(info: UnmanagedSessionInfo): Thread | undefined;
}

// ---------------------------------------------------------------------------------------------
// Permissions — PermissionRequest long-poll (D12–D17, 0002 D15, DECISIONS: 600/590/580 s)
// ---------------------------------------------------------------------------------------------

export interface PermissionRequestInput {
  threadId: string;
  sessionId?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  permissionMode?: string;
  /** HookContext.expiryMs. */
  expiryMs?: number;
}

export type PermissionCancelReason =
  /** Hook connection closed: terminal No/Esc (D16) or Claude Code's hook timeout. */
  | "hook_disconnected"
  /** Matching PostToolUse, or a later PreToolUse / Stop / UserPromptSubmit: answered Yes in the terminal (D16). */
  | "answered_in_terminal"
  | "session_ended"
  | "thread_deleted";

/** How a long-poll ended, plus the exact stdout for the hook (`{}` unless allowed/denied). */
export interface PermissionOutcome {
  permission: PermissionRequest;
  output: PermissionHookOutput;
}

export interface PermissionBroker {
  /**
   * New `pending` record: 128-bit random id, inputDigest = sha256(canonicalJson(toolInput)),
   * expiresAt = createdAt + PERMISSION_EXPIRY_MS, toolUseId from D17 correlation when known.
   * Publishes permission.requested and sets the thread `needs_input`.
   */
  create(input: PermissionRequestInput): PermissionRequest;
  /**
   * Resolves when the record leaves `pending` (decided, expired at 580 s, cancelled). An aborted
   * `signal` cancels it with "hook_disconnected" (decidedBy `terminal`).
   */
  awaitOutcome(permissionId: string, signal?: AbortSignal): Promise<PermissionOutcome>;
  /**
   * POST /v1/permissions/:id (H2 baseline: any authenticated client). One-shot CAS via
   * Store.settlePermission; 404 unknown, 409 threadId/inputDigest mismatch or already decided,
   * 410 expired or cancelled. Publishes permission.resolved and audits (0002 D16).
   * `by` is the listener class of the caller (default `local`).
   */
  decide(permissionId: string, req: PermissionDecisionRequest, by?: PermissionDecidedBy): PermissionRequest;
  /** Cancel one pending record; undefined when it is not pending. */
  cancel(permissionId: string, reason: PermissionCancelReason): PermissionRequest | undefined;
  /**
   * D16: cancel the pending records of a session — only those with the same toolName + inputDigest
   * when `match` is given (PostToolUse), else all of them (later PreToolUse/Stop/UserPromptSubmit,
   * SessionEnd).
   */
  cancelForSession(
    sessionId: string,
    reason: PermissionCancelReason,
    match?: { toolName: string; inputDigest: string },
  ): PermissionRequest[];
  /** Expire every pending record with expiresAt ≤ now (timer, and at startup for records left pending). */
  expireDue(now: number): PermissionRequest[];
  /**
   * D17: remember a PreToolUse (or transcript tool_use) so a PermissionRequest ~100 ms later with the
   * same session + toolName + inputDigest gets its toolUseId (published as permission.updated when late).
   */
  notePreToolUse(sessionId: string, toolUseId: string, toolName: string, toolInput: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------------------------
// Transcripts — tailer, normalizer, fork detector, agent inference (SPEC §4.3, D2, D5–D7, D19–D24)
// ---------------------------------------------------------------------------------------------

/** Non-message facts from a jsonl line (subagents report §5.1 "metadata"). */
export type TranscriptMeta =
  | { kind: "title"; source: "ai-title" | "custom-title" | "agent-name"; title: string }
  | { kind: "permission_mode"; mode: string }
  | { kind: "derived_from"; sessions: { id: string; via: string }[] }
  | { kind: "last_prompt"; leafUuid: string }
  | { kind: "continued_in"; sessionId: string };

/** Parsed `<task-notification>` (D22). */
export interface TaskNotification {
  taskId: string;
  toolUseId?: string;
  /** `completed` | `failed` | `stopped` | `killed` (others kept verbatim). */
  status: string;
  summary?: string;
  result?: string;
  outputFile?: string;
  usage?: { subagentTokens?: number; toolUses?: number; durationMs?: number };
}

export interface LineContext {
  sessionId: string;
  /** Set for subagent transcript files. */
  agentId?: string;
}

export interface NormalizedLine {
  messages: TranscriptMessage[];
  meta: TranscriptMeta[];
  /** Only from user text, `attachment.queued_command.prompt` and `queue-operation` enqueue (D22). */
  notifications: TaskNotification[];
  /** Chain links of any line that has a uuid (also non-message lines), for D6/D7 walks. */
  chain?: { uuid: string; parentUuid?: string; logicalParentUuid?: string };
}

/** Pure line → messages mapping. Never throws on unknown or malformed shapes (D24). */
export interface TranscriptNormalizer {
  normalizeLine(line: unknown, ctx: LineContext): NormalizedLine;
}

export interface LineageResult {
  parentSessionId?: string;
  via?: SessionLineageVia;
  /** D5.2 unresolved tie (no usable birth time): candidates, oldest first. */
  candidates?: string[];
  forkPointMessageUuid?: string;
  forkPointMessageIndex?: number;
  method: "derived-from" | "uuid-overlap" | "none";
}

/**
 * D5 (parent: `derived-from` union minus self/subprocess/compact, most-derived id, via preference
 * branch > fork/background > clear; fallback: first-uuid set membership, most shared uuids, birth-time
 * tie-break, else ambiguous) and D6 (fork point = parentUuid of the first child line not in the parent).
 * Re-run when the child file grows: `derived-from` is rewritten several times.
 */
export interface ForkDetector {
  detect(sessionId: string): Promise<LineageResult>;
}

/** Inputs to the agent row rules, from hooks or from the transcript when hooks were missed. */
export type AgentSignal =
  | {
      kind: "tool_use";
      threadId: string;
      sessionId: string;
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      /** PreToolUse `agent_id` (nested agents). */
      parentAgentId?: string;
      at: number;
    }
  | {
      kind: "tool_result";
      sessionId: string;
      toolUseId: string;
      /** `async_launched` | `completed` | `forked` (treated as async, Q16) | other. */
      status?: string;
      agentId?: string;
      outputFile?: string;
      backgroundTaskId?: string;
      backgroundOutputPath?: string;
      /** Real main transcript path (from PostToolUse, never SessionStart(resume), D2). */
      transcriptPath?: string;
      at: number;
    }
  /** What a running subagent did last (its transcript). */
  | { kind: "agent_doing"; sessionId: string; agentId: string; doing: string; at: number }
  | { kind: "subagent_start"; sessionId: string; agentId: string; agentType?: string; at: number }
  | { kind: "subagent_stop"; sessionId: string; agentId: string; transcriptPath?: string; at: number }
  | {
      kind: "background_tasks";
      sessionId: string;
      /** Stop / SubagentStop `background_tasks[]` snapshot (D20 reconciliation). */
      tasks: { id: string; type: string; status?: string; description?: string }[];
      at: number;
    }
  | { kind: "task_notification"; sessionId: string; notification: TaskNotification; at: number }
  | {
      kind: "agent_meta";
      sessionId: string;
      agentId: string;
      /** From `agent-<id>.meta.json` (re-read on change). */
      meta: {
        toolUseId?: string;
        description?: string;
        agentType?: string;
        finished?: boolean;
        stoppedByUser?: boolean;
        workflow?: AgentWorkflow;
      };
      parentAgentId?: string;
      transcriptPath: string;
      at: number;
    }
  | {
      kind: "shell_trailer";
      sessionId: string;
      backgroundTaskId: string;
      exitCode?: number;
      killed: boolean;
      at: number;
    };

/**
 * D19–D21 in one place for both sources (hooks, transcript). Buffers out-of-order signals (SubagentStart
 * and PostToolUse arrive in the same ms). Writes the Store and publishes agent.started / agent.updated /
 * agent.ended; returns the rows it changed. SubagentStop never closes a row (Q3).
 */
export interface AgentTracker {
  apply(signal: AgentSignal): Agent[];
  /** D21: open rows of the session/thread → interrupted (SessionEnd, pane gone, recovery). */
  interruptOpen(filter: { threadId?: string; sessionId?: string }, at: number): Agent[];
}

export interface TranscriptQuery {
  threadId: string;
  /** Default: the thread's activeSessionId. */
  sessionId?: string;
  agentId?: string;
  cursor?: string;
  limit?: number;
}

/** Newly tailed lines of one file, in file order. */
export interface TranscriptBatch {
  path: string;
  sessionId: string;
  agentId?: string;
  messages: TranscriptMessage[];
  meta: TranscriptMeta[];
  notifications: TaskNotification[];
}

/** A main-session file that no ccx thread claimed (plain terminal, TUI /fork background, D10). */
export interface DiscoveredSession {
  sessionId: string;
  path: string;
  cwd?: string;
  derivedFrom?: { id: string; via: string }[];
}

/**
 * D23 globs under ~/.claude/projects (main sessions, `*\/subagents/**\/agent-*.jsonl`, `agent-*.meta.json`),
 * shell outputs from toolUseResult.backgroundOutputPath. D24: byte offsets, partial-line buffering,
 * defensive parsing. Feeds TranscriptNormalizer → events `transcript.appended`, AgentTracker, ForkDetector.
 */
export interface TranscriptTailer {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Arm or refresh watching for a session (hooks report the real transcript_path on most events, D2). */
  track(sessionId: string, hint?: { transcriptPath?: string; cwd?: string; threadId?: string }): void;
  /** D2: glob(~/.claude/projects/*\/<sid>.jsonl). undefined when absent; CcxError("conflict") on duplicates. */
  locate(sessionId: string): Promise<string | undefined>;
  /** GET /v1/threads/:id/transcript: D7 chain from the newest leaf, oldest first, paged backwards. */
  page(query: TranscriptQuery): Promise<TranscriptPage>;
  /** The transcript file a query refers to (same checks as `page`); undefined before the first turn. */
  resolvePath(query: TranscriptQuery): Promise<string | undefined>;
  onBatch(listener: (batch: TranscriptBatch) => void): Unsubscribe;
  onNewSession(listener: (session: DiscoveredSession) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------------------------
// Recovery (SPEC §4.6, D29)
// ---------------------------------------------------------------------------------------------

export interface RecoveryReport {
  /** Threads whose window was missing and recreated (idle until opened, unless pinned). */
  windowsRecreated: string[];
  /**
   * Threads whose claude process was started immediately (pinned, or working). After the daemon verified them
   * (ThreadService.verifyResumed): only those where a live claude runs the expected session.
   */
  resumed: string[];
  /** Started, but no live claude with the expected session came up (e.g. it ended at once): ready to resume. */
  resumeUnverified?: string[];
  agentsInterrupted: number;
  /** tmux windows with no matching thread (left alone, reported only). */
  orphanWindows: string[];
  /** D29.7 / D4.5: forks whose file never appeared, re-launched with the same pendingSessionId. */
  pendingForks?: string[];
  /** Permission records left `pending` by the previous daemon run, now expired. */
  permissionsExpired?: number;
  /** Threads in a macOS privacy folder not accessible yet: no window made (dormant until opened). */
  deferred?: string[];
}

/**
 * Start-up reconciliation of SQLite with live tmux (D29): ensure server/session, configure hooks,
 * one lazy placeholder per open thread without a window (status `dormant`), release pinned threads,
 * cross-check `claude agents --json --all` (D11), interrupt open agents (D21), relaunch pending forks.
 * Never starts N claude processes at once; never kills windows it does not own.
 */
export interface Recovery {
  reconcile(): Promise<RecoveryReport>;
}

// ---------------------------------------------------------------------------------------------
// Installer — `ccx install` / `ccx uninstall` (SPEC §4.2, D34, D35, H6, Q13, Q14)
// ---------------------------------------------------------------------------------------------

export interface InstallOptions {
  /** HOME whose ~/.claude/settings.json is edited (tests: a temp dir, never the real one). */
  home: string;
  ccxHome: string;
  /** Default `<home>/.claude/settings.json`. */
  settingsPath?: string;
  /** Absolute path of the hook script (packages/hooks `ccx-hook`). */
  hookBin: string;
  /** Absolute path of the statusline relay (`ccx-statusline`); wraps the existing statusLine.command. */
  statuslineBin: string;
  /** H6 opt-in: `permissions.deny` for `$CCX_HOME/**`. Off by default. */
  harden?: boolean;
  /** Report what would change without writing. */
  dryRun?: boolean;
}

export interface InstallChange {
  path: string;
  action: "add" | "update" | "remove" | "unchanged";
  /** e.g. "hook PermissionRequest (matcher *, timeout 600)". */
  description: string;
}

export interface InstallReport {
  changes: InstallChange[];
  /** Copy of the settings file taken before the first write. */
  backupPath?: string;
}

/**
 * Writes HOOK_REGISTRATIONS (@ccx/protocol) into user settings next to the user's own hooks (D34:
 * additive, never replacing Orca/plugin entries), wraps statusLine (D35), and nothing else by default:
 * no `--permission-mode` (Q9), no MCP allow rule unless the 0002 D17 caps are in place (Q13), no
 * trust flags (Q12), no persistent allow rules (0002 D15). Idempotent; uninstall restores exactly.
 */
export interface Installer {
  install(opts: InstallOptions): Promise<InstallReport>;
  uninstall(opts: InstallOptions): Promise<InstallReport>;
  /** What install would change (dry run). */
  status(opts: InstallOptions): Promise<InstallReport>;
}
