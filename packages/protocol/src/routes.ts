import type {
  AdoptCheckResponse,
  AdoptRequest,
  ClaudeLaunchSettings,
  CreateGroupRequest,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateTerminalRequest,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteGroupResponse,
  DeleteProjectResponse,
  DeleteTerminalResponse,
  DeleteThreadRequest,
  DeleteThreadResponse,
  DirListResponse,
  FolderAccessResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  GroupResponse,
  HandoffPreview,
  HandoffRequest,
  HealthResponse,
  HistorySearchResponse,
  HookEventName,
  HookIngestRequest,
  HookIngestResponse,
  Job,
  JobAccepted,
  LaneShellResponse,
  ListAgentsResponse,
  ListBranchesResponse,
  ListDevicesResponse,
  ListGroupsResponse,
  ListLanesResponse,
  ListModelsResponse,
  ListTerminalsResponse,
  ListWorktreesResponse,
  MoveWorktreeRequest,
  MoveWorktreeResponse,
  OkResponse,
  OutsideSessionsRequest,
  OutsideSessionsSettings,
  PairingClaimRequest,
  PairingClaimResponse,
  PairingDecisionResponse,
  PairingOffer,
  PairingPendingResponse,
  PairingPollRequest,
  PairingPollResponse,
  PathStatResponse,
  PermissionDecisionRequest,
  PermissionDecisionResponse,
  PermissionHookOutput,
  PrerequisitesResponse,
  ProjectDeletePreview,
  PromptRequest,
  PromptResponse,
  RenameBranchRequest,
  ScrollPosition,
  ScrollRequest,
  SetModelRequest,
  SetModelResponse,
  SizeControlRequest,
  SizeControlResponse,
  StateSnapshot,
  TakeoverRequest,
  TakeoverResponse,
  TerminalResponse,
  ThreadChangesResponse,
  ThreadDeletePreview,
  ThreadFolderResponse,
  TranscriptPage,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UpdateProjectResponse,
  UpdateTerminalRequest,
  UpdateThreadRequest,
  UpdateThreadResponse,
  UploadResponse,
  UsageLimits,
  UsageSummary,
  ViewAgentRequest,
} from "./generated/types";

/** Default daemon port (overridable with CCX_PORT). */
export const DEFAULT_PORT = 47800;

/** Every route (HTTP and WS upgrade) requires `Authorization: Bearer <token>`. */
export const AUTH_SCHEME = "Bearer";

/**
 * Clients that cannot set headers on a WebSocket upgrade (browsers/webviews) may instead offer the
 * subprotocol `${WS_BEARER_PROTOCOL_PREFIX}<token>` (loopback listener only, ADR 0002 D10). Tokens are
 * never accepted in query strings.
 */
export const WS_BEARER_PROTOCOL_PREFIX = "ccx.bearer.";

/** WS /v1/events query parameter: replay events with seq > since (else a fresh `snapshot` is sent first). */
export const WS_SINCE_PARAM = "since";

/**
 * DELETE /v1/threads/:id query parameter: delete even if the branch is unmerged.
 * DELETE /v1/projects/:id: also delete the project's threads (see `DeleteProjectResponse`).
 */
export const DELETE_FORCE_PARAM = "force";

/** GET /v1/threads/:id/transcript query parameters (see `TranscriptPage`). */
export const TRANSCRIPT_PARAMS = {
  /** Session to read (default: the thread's activeSessionId). */
  sessionId: "sessionId",
  /** Read this subagent's transcript instead of the main session. */
  agentId: "agentId",
  /** Opaque `nextCursor` of the previous page. */
  cursor: "cursor",
  /** Messages per page (default TRANSCRIPT_PAGE_DEFAULT, max TRANSCRIPT_PAGE_MAX). */
  limit: "limit",
} as const;
export const TRANSCRIPT_PAGE_DEFAULT = 200;

/**
 * GET /v1/threads/:id/media query parameters: the bytes of one image referenced by the transcript.
 * `source=block` (default): the `index`-th image block of the line `uuid` (see `ImageRef`).
 * `source=file`: the `index`-th path of a `SendUserFile` tool_use in line `uuid` — served only when it is
 * an image file (png/jpg/gif/webp/heic) under the size limit, so the route never reads arbitrary files.
 */
export const MEDIA_PARAMS = {
  sessionId: "sessionId",
  agentId: "agentId",
  uuid: "uuid",
  index: "index",
  source: "source",
} as const;
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
export const TRANSCRIPT_PAGE_MAX = 1000;

/**
 * WS /v1/threads/:id/pty and WS /v1/lanes/:id/pty query parameters: initial terminal size. Served on the
 * loopback AND the Tailscale listener (DECISIONS-2026-12-13 "PTY over Tailscale": token + Tailscale whois +
 * Host/Origin guards; the bearer subprotocol stays loopback-only, so remote clients send the header).
 * Binary frames carry raw terminal bytes; text frames carry `PtyClientMessage` / `PtyServerMessage` JSON. On a
 * lane PTY the `threadId` fields of those messages carry the lane id (the terminal id on WS /v1/terminals/:id/pty).
 * `role` (`PtyRole`): `primary` sets the window size, `viewer` never resizes it (default: primary on loopback with the
 * Mac's token, viewer otherwise). While no primary is attached to a window, a viewer gets size control automatically
 * (a `role` frame says so, also in `ready`); a primary that attaches later takes it back (`role: viewer` to the
 * viewer), and when the last primary leaves a viewer gets it again. `open=false`: only attach, never start what ended
 * there (its last screen stays readable; POST …/open starts it). An older daemon ignores it.
 */
export const PTY_PARAMS = {
  cols: "cols",
  rows: "rows",
  role: "role",
  lineScroll: "lineScroll",
  open: "open",
} as const;

/**
 * GET /v1/threads/:id/history query parameters. `q`: what to find (required, 1–500 characters); `regex=true`: `q` is a
 * JavaScript regular expression; `case=true`: case-sensitive (default: not); `limit`: newest matches returned (default
 * HISTORY_LIMIT_DEFAULT, max HISTORY_LIMIT_MAX); `context`: lines before/after each match (default 2, max 10).
 */
export const HISTORY_PARAMS = { q: "q", regex: "regex", case: "case", limit: "limit", context: "context" } as const;
export const HISTORY_LIMIT_DEFAULT = 200;
export const HISTORY_LIMIT_MAX = 1000;

/**
 * GET /v1/projects/:id/branches query parameters (all optional). `q`: fuzzy filter on the name; `title`: also answer
 * `suggested`, a free new branch name for that title; `limit`: at most this many branches (default
 * BRANCH_LIMIT_DEFAULT, max BRANCH_LIMIT_MAX).
 */
export const BRANCH_PARAMS = { q: "q", title: "title", limit: "limit" } as const;
export const BRANCH_LIMIT_DEFAULT = 200;
export const BRANCH_LIMIT_MAX = 1000;

/**
 * DELETE /v1/threads/:id (and its delete-preview) query parameters, the same as the `DeleteThreadRequest` body keys:
 * `true` / `false`; absent = the default (`defaultChecked`). DELETE_FORCE_PARAM=true sets all three.
 */
export const DELETE_CHOICE_PARAMS = {
  removeWorktree: "removeWorktree",
  deleteBranch: "deleteBranch",
  discardChanges: "discardChanges",
} as const;

/** DELETE /v1/threads/:id query parameter: DeleteThreadRequest.branchTip (the body wins). */
export const DELETE_BRANCH_TIP_PARAM = "branchTip";

/**
 * GET /v1/fs/list, /v1/fs/stat, /v1/fs/file query parameters. `path` is absolute or starts with `~` (the daemon
 * user's home); `hidden=1` lists dot files too. These routes serve a paired device (another Mac's folder picker,
 * Markdown reader) with what its terminal could already read: they add no access.
 * `download=1` on /v1/fs/file: the file is saved, not read into memory, so it may be large (a video).
 */
export const FS_PARAMS = { path: "path", hidden: "hidden", download: "download" } as const;
/** Entries of one GET /v1/fs/list answer at most (DirListResponse.truncated says when more were left out). */
export const FS_LIST_MAX = 5000;
/** GET /v1/fs/file serves files up to this size (413 above). */
export const FS_FILE_MAX_BYTES = 25 * 1024 * 1024;
/** And with `download=1` up to this one. */
export const FS_DOWNLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** POST /v1/uploads query parameters: the file's name, and the thread it was dropped on (its own folder). */
export const UPLOAD_PARAMS = { name: "name", threadId: "threadId" } as const;
/** Largest upload (413 above). */
export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Uploads are removed this many days after they were saved. */
export const UPLOAD_KEEP_DAYS = 7;

/** GET /v1/models query parameter: the models of this thread's agent (absent: Claude Code's). */
export const MODEL_PARAMS = { threadId: "threadId" } as const;

/** GET /v1/threads/:id/handoff query parameter: AgentInfo.id of the agent that would take over (required). */
export const HANDOFF_PARAMS = { to: "to" } as const;

/** GET /v1/lanes query parameters (both optional, combined with AND). */
export const LANE_PARAMS = { threadId: "threadId", projectId: "projectId" } as const;

/**
 * Headers of the raw hook routes (POST /v1/hooks/:event, POST /v1/statusline). Each mirrors a
 * `HookIngestRequest` field; all are omitted when unknown. ADR 0001 D8: thread id first, then pane, then pid.
 */
export const HOOK_HEADERS = {
  /** CCX_THREAD_ID of the claude process (absent = unmanaged session). */
  threadId: "X-Ccx-Thread-Id",
  /** TMUX_PANE of the hook process (e.g. `%7`). */
  tmuxPane: "X-Ccx-Tmux-Pane",
  /** PID of the claude process (the hook's parent). */
  claudePid: "X-Ccx-Claude-Pid",
} as const;

/**
 * AgentInfo.id of the coding agent whose shell the `ccx` command runs in. Like the thread that ccx's own tools name in
 * HOOK_HEADERS.threadId, it says whose request this is: an agent reaches threads of its own agent only, else 403.
 */
export const AGENT_HEADER = "X-Ccx-Agent";

/** Every ingestible hook event (ADR 0002 D14 allowlist, shared with packages/hooks). */
export const HOOK_EVENT_NAMES = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "StopFailure",
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "SubagentStop",
  "PermissionRequest",
  "PreCompact",
  "PostCompact",
  "MessageDisplay",
  "Statusline",
] as const satisfies readonly HookEventName[];

/** Compile-time check that HOOK_EVENT_NAMES lists every HookEventName (fails to typecheck otherwise). */
type AssertNever<T extends never> = T;
export type HookEventNamesComplete = AssertNever<Exclude<HookEventName, (typeof HOOK_EVENT_NAMES)[number]>>;

/**
 * Claude Code hook registrations `ccx install` writes into user settings (SPEC §4.2 as amended:
 * ADR 0001 §3.4, Q3, Q4, Q7). `Statusline` is not a hook: it is the wrapped `statusLine.command`.
 * Only PermissionRequest blocks; every other hook POSTs and exits 0 within HOOK_TOTAL_TIMEOUT_MS.
 */
export interface HookRegistration {
  event: Exclude<HookEventName, "Statusline">;
  /** Tool-name matcher (tool events only). */
  matcher?: string;
  /** Claude Code hook `timeout` in seconds, when it must be set explicitly. */
  timeoutSec?: number;
  blocking: boolean;
}

export const HOOK_REGISTRATIONS: readonly HookRegistration[] = [
  { event: "SessionStart", blocking: false },
  { event: "SessionEnd", blocking: false },
  { event: "UserPromptSubmit", blocking: false },
  { event: "Notification", blocking: false },
  { event: "Stop", blocking: false },
  { event: "PreToolUse", matcher: "Agent|Task|Bash", blocking: false },
  { event: "PostToolUse", matcher: "Agent|Task|Bash", blocking: false },
  { event: "SubagentStart", blocking: false },
  { event: "SubagentStop", blocking: false },
  { event: "PermissionRequest", matcher: "*", timeoutSec: 600, blocking: true },
  { event: "PreCompact", blocking: false },
  { event: "PostCompact", blocking: false },
];

/**
 * Only for claudes the daemon launches, and only when claude is new enough: the text of a reply while it is written
 * (`transcript.partial`). Claude Code waits for this hook before it shows each batch of lines, so its timeout is short.
 * Versions before 2.1.101 ignore a whole settings file that names a hook event they do not know.
 */
export const LIVE_TEXT_HOOK: HookRegistration = { event: "MessageDisplay", timeoutSec: 2, blocking: false };
/** Also the version from which launch settings start hooks without a shell (`args`, which came with 2.1.139). */
export const LIVE_TEXT_MIN_CLAUDE_VERSION = "2.1.152";

/**
 * A turn that ended with an API error or a usage limit, for which Claude Code sends no Stop. Launch settings only, and
 * only together with LIVE_TEXT_HOOK: a claude that old may not know the event (see there).
 */
export const TURN_FAILED_HOOK: HookRegistration = { event: "StopFailure", blocking: false };

/**
 * Hooks for daemon-launched claude (docs/architecture/daemon.md "Hooks for managed threads"). The daemon
 * passes `--settings $CCX_HOME/launch-settings.json`, whose hook commands end in LAUNCH_HOOK_ARG, and sets
 * `LAUNCH_HOOKS_ENV=1` in the claude env. A globally installed ccx hook (`ccx install`, no LAUNCH_HOOK_ARG)
 * that sees LAUNCH_HOOKS_ENV=1 exits at once without sending anything, so every event reaches the daemon
 * exactly once whether or not ccx is also installed globally. `--settings` merges with user settings
 * (VERIFIED, ADR 0001 §3.10), and the two command strings differ, so Claude Code never dedupes one away.
 */
export const LAUNCH_HOOKS_ENV = "CCX_LAUNCH_HOOKS";
export const LAUNCH_HOOK_ARG = "--ccx-launch";
/** File name of the `--settings` file under $CCX_HOME. */
export const LAUNCH_SETTINGS_FILE = "launch-settings.json";

/** Total budget of a non-blocking hook or the statusline relay (ADR 0002 D14, S14). */
export const HOOK_TOTAL_TIMEOUT_MS = 500;

/**
 * PermissionRequest timing (DECISIONS 2026-12-13, ADR 0001 D15): Claude Code hook `timeout` 600 s,
 * the hook's HTTP client gives up at 590 s, the daemon expires the record and answers `{}` at 580 s.
 * The TUI prompt is on screen the whole time (first answer wins).
 */
export const PERMISSION_HOOK_TIMEOUT_SEC = 600;
export const PERMISSION_CLIENT_TIMEOUT_MS = 590_000;
export const PERMISSION_EXPIRY_MS = 580_000;

/** Hook stdout meaning "no decision": Claude Code keeps its own TUI prompt. */
export const NO_PERMISSION_DECISION: PermissionHookOutput = {};

/**
 * SPEC §4.7 routes (as amended, docs/spec-amendments.md) plus health, hook ingest, project
 * registration, thread updates, open (lazy resume), trust, transcript pages and the PTY bridge.
 * `:param` segments are path parameters. `GET` routes marked WS are WebSocket upgrades.
 */
export const ROUTES = {
  health: { method: "GET", path: "/v1/health" },
  /** macOS privacy folders: probe again (makes the "access files in your Desktop folder" prompt appear). */
  folderAccess: { method: "POST", path: "/v1/folder-access" },
  /** Check tmux / claude / git again now (HealthResponse.prerequisites is refreshed every minute). */
  prerequisites: { method: "POST", path: "/v1/prerequisites" },
  state: { method: "GET", path: "/v1/state" },
  /** WS stream of `Event`. */
  events: { method: "GET", path: "/v1/events" },
  createProject: { method: "POST", path: "/v1/projects" },
  /** {name?, pinned?}: rename / pin a project. */
  updateProject: { method: "PATCH", path: "/v1/projects/:id" },
  /** ?force=true deletes the project's threads too; never touches the project folder. */
  deleteProject: { method: "DELETE", path: "/v1/projects/:id" },
  /** Exactly what DELETE /v1/projects/:id?force=true would do now (processes, folders, branches). */
  projectDeletePreview: { method: "GET", path: "/v1/projects/:id/delete-preview" },
  /** A long operation (JobAccepted.jobId): progress and its receipt (kept 24 h). */
  getJob: { method: "GET", path: "/v1/jobs/:id" },
  /** Local + remote branches for the new-worktree picker. Query: BRANCH_PARAMS. */
  projectBranches: { method: "GET", path: "/v1/projects/:id/branches" },
  /** Linked worktrees of a repo project (ccx-made and external), read from git now. */
  projectWorktrees: { method: "GET", path: "/v1/projects/:id/worktrees" },
  /** Thread groups of a project, by `order` (also StateSnapshot.groups). */
  projectGroups: { method: "GET", path: "/v1/projects/:id/groups" },
  /** CreateGroupRequest {name, color?} → 201 GroupResponse; the group goes last. */
  createGroup: { method: "POST", path: "/v1/projects/:id/groups" },
  /** UpdateGroupRequest {name?, color?, order?, collapsed?}: rename, recolor, move, collapse. */
  updateGroup: { method: "PATCH", path: "/v1/groups/:id" },
  /** Its threads become ungrouped (never deleted). */
  deleteGroup: { method: "DELETE", path: "/v1/groups/:id" },
  createThread: { method: "POST", path: "/v1/threads" },
  /** {title?, statusNote?, pinned?, done?, parentThreadId?, groupId?} — rename, note, pin, done, move in the tree / to a group. */
  updateThread: { method: "PATCH", path: "/v1/threads/:id" },
  /** Tab opened: release the dormant window (lazy resume) or restart an exited claude. */
  openThread: { method: "POST", path: "/v1/threads/:id/open" },
  /** Human answer "trust this folder" to the dialog on screen (Q12); 409 when no dialog is shown. */
  trustThread: { method: "POST", path: "/v1/threads/:id/trust" },
  /** Move an outside session into ccx. Body (optional): AdoptRequest. 409 while a second writer is possible. */
  adoptThread: { method: "POST", path: "/v1/threads/:id/adopt" },
  /** What adoptThread would do now: the claude processes in the folder and the conversation each writes. */
  adoptCheck: { method: "GET", path: "/v1/threads/:id/adopt" },
  /** "Outside-session integration": ccx's hooks in Claude Code's user settings (consent in the app's Settings). */
  outsideSessions: { method: "GET", path: "/v1/settings/outside-sessions" },
  setOutsideSessions: { method: "PUT", path: "/v1/settings/outside-sessions" },
  /** How ccx starts Claude Code (permission prompts). Changed on the Mac itself only. */
  claudeSettings: { method: "GET", path: "/v1/settings/claude" },
  /** `?range=24h|7d|30d|90d` (default 7d), `&agent=claude|codex`, `&refresh=true`. */
  usage: { method: "GET", path: "/v1/usage" },
  /** `?refresh=true`. */
  usageLimits: { method: "GET", path: "/v1/usage/limits" },
  setClaudeSettings: { method: "PUT", path: "/v1/settings/claude" },
  /** Kill the outside claude running this thread's session (Thread.openElsewhere) and resume it in ccx. */
  takeoverThread: { method: "POST", path: "/v1/threads/:id/takeover" },
  prompt: { method: "POST", path: "/v1/threads/:id/prompt" },
  /** Stop the current turn (Esc in Claude Code). Prompts queued meanwhile are read next. 409 while a dialog is open. */
  interruptThread: { method: "POST", path: "/v1/threads/:id/interrupt" },
  /** Switch the terminal to one of Claude's running agents, or back (ViewAgentRequest). 409 when it cannot get there. */
  viewAgent: { method: "POST", path: "/v1/threads/:id/view-agent" },
  /** The coding agents a thread can run, and whether each is ready (also StateSnapshot.availableAgents). */
  agents: { method: "GET", path: "/v1/agents" },
  /** What a handoff to another agent would send. Query: HANDOFF_PARAMS. */
  handoffPreview: { method: "GET", path: "/v1/threads/:id/handoff" },
  /** Give the thread to another agent. For the user only: 403 for an agent's own tools (X-Ccx-Thread-Id). */
  handoff: { method: "POST", path: "/v1/threads/:id/handoff" },
  /** Back to the agent and session the thread was handed over from (Thread.handoff). For the user only. */
  undoHandoff: { method: "POST", path: "/v1/threads/:id/handoff/undo" },
  /** The models and effort levels Claude Code, or a thread's agent, offers. Query: MODEL_PARAMS. */
  models: { method: "GET", path: "/v1/models" },
  /** Model and effort of the running session. */
  setModel: { method: "POST", path: "/v1/threads/:id/model" },
  fork: { method: "POST", path: "/v1/threads/:id/fork" },
  /** Body (optional) DeleteThreadRequest, or DELETE_CHOICE_PARAMS / ?force=true. */
  deleteThread: { method: "DELETE", path: "/v1/threads/:id" },
  /** `git branch -m` in the thread's own worktree (RenameBranchRequest). */
  renameBranch: { method: "POST", path: "/v1/threads/:id/rename-branch" },
  /** Rename the thread's worktree folder (MoveWorktreeRequest); only while nothing runs in it. */
  moveWorktree: { method: "POST", path: "/v1/threads/:id/move-worktree" },
  /** Exactly what DELETE /v1/threads/:id (same ?force) would do now. */
  threadDeletePreview: { method: "GET", path: "/v1/threads/:id/delete-preview" },
  /** Files the work in the thread's folder changed, against the default branch and uncommitted (read-only git). */
  threadChanges: { method: "GET", path: "/v1/threads/:id/changes" },
  /** The folder the program in the thread's terminal works in now. */
  threadFolder: { method: "GET", path: "/v1/threads/:id/folder" },
  /** Query: TRANSCRIPT_PARAMS. */
  transcript: { method: "GET", path: "/v1/threads/:id/transcript" },
  media: { method: "GET", path: "/v1/threads/:id/media" },
  /** Search the terminal's whole scrollback. Query: HISTORY_PARAMS. */
  history: { method: "GET", path: "/v1/threads/:id/history" },
  /** Where the terminal is scrolled (copy mode). */
  scrollPosition: { method: "GET", path: "/v1/threads/:id/scroll" },
  /** Scroll the terminal to a history line, or page / top / live (ScrollRequest). */
  scroll: { method: "POST", path: "/v1/threads/:id/scroll" },
  /** WS PTY bridge to the thread's tmux window through a grouped view session (loopback + Tailscale). */
  pty: { method: "GET", path: "/v1/threads/:id/pty" },
  /** Child terminals (AuxTerminal) of a thread: the apps' bottom drawer. */
  threadTerminals: { method: "GET", path: "/v1/threads/:id/terminals" },
  /** CreateTerminalRequest {title?, cwd?} → 201 TerminalResponse: a login shell in a new tmux window. */
  createTerminal: { method: "POST", path: "/v1/threads/:id/terminals" },
  /** UpdateTerminalRequest {title}: rename (stops the automatic title). */
  updateTerminal: { method: "PATCH", path: "/v1/terminals/:id" },
  /** Kill the terminal's window (what runs in it stops). */
  deleteTerminal: { method: "DELETE", path: "/v1/terminals/:id" },
  /** WS PTY bridge to a child terminal (a dead shell is restarted first); same frames and roles as `pty`. */
  terminalPty: { method: "GET", path: "/v1/terminals/:id/pty" },
  /** Terminals showing the thread and which one sets its size. */
  sizeControl: { method: "GET", path: "/v1/threads/:id/size-control" },
  /** Hand size control to one terminal (SizeControlRequest); the other primaries become viewers. */
  giveSizeControl: { method: "POST", path: "/v1/threads/:id/size-control" },
  /** Observed lanes of workspace projects (ADR 0003). Query: LANE_PARAMS. */
  lanes: { method: "GET", path: "/v1/lanes" },
  /** Ensure a shell window (not claude) in the lane's worktree, in tmux session `ccx`. */
  laneShell: { method: "POST", path: "/v1/lanes/:id/shell" },
  /** WS PTY bridge to the lane's shell window (created on demand); same frames as `pty`. */
  lanePty: { method: "GET", path: "/v1/lanes/:id/pty" },
  decidePermission: { method: "POST", path: "/v1/permissions/:id" },
  /** A folder of the daemon's Mac (FS_PARAMS): another Mac's folder picker. */
  fsList: { method: "GET", path: "/v1/fs/list" },
  /** Whether a path exists there and what it is (404 when not). */
  fsStat: { method: "GET", path: "/v1/fs/stat" },
  /** The bytes of a file there (at most FS_FILE_MAX_BYTES, or FS_DOWNLOAD_MAX_BYTES with download=1), with an ETag; If-None-Match → 304. */
  fsFile: { method: "GET", path: "/v1/fs/file" },
  /** Raw bytes of a file dropped or pasted on another Mac (UPLOAD_PARAMS) → 201 UploadResponse. */
  upload: { method: "POST", path: "/v1/uploads" },
  /** Pairing (loopback, the Mac's own token): open the pairing window (code + QR payload + reachability). */
  pairingOffer: { method: "POST", path: "/v1/pairing" },
  /** Close the pairing window. */
  pairingCancel: { method: "DELETE", path: "/v1/pairing" },
  /** NO Authorization (the phone has no token yet); Tailscale listener; rate-limited. */
  pairingClaim: { method: "POST", path: "/v1/pairing/claim" },
  /** NO Authorization: the claimant polls with its pollToken until approved / denied / expired. */
  pairingPoll: { method: "POST", path: "/v1/pairing/claim/poll" },
  /** Loopback, the Mac's own token: claims waiting for an answer. */
  pairingPending: { method: "GET", path: "/v1/pairing/pending" },
  pairingApprove: { method: "POST", path: "/v1/pairing/:id/approve" },
  pairingDeny: { method: "POST", path: "/v1/pairing/:id/deny" },
  /** Loopback, the Mac's own token: paired devices; DELETE revokes one (its sockets close with 4401). */
  devices: { method: "GET", path: "/v1/devices" },
  revokeDevice: { method: "DELETE", path: "/v1/devices/:id" },
  /** Wrapped hook payload (`HookIngestRequest`). */
  hooks: { method: "POST", path: "/v1/hooks" },
  /** Raw hook stdin + HOOK_HEADERS. PermissionRequest long-polls and answers a `PermissionHookOutput`. */
  hookEvent: { method: "POST", path: "/v1/hooks/:event" },
  /** Raw statusline stdin + HOOK_HEADERS (same as POST /v1/hooks/Statusline). */
  statusline: { method: "POST", path: "/v1/statusline" },
} as const satisfies Record<string, { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: `/v1/${string}` }>;

export type RouteName = keyof typeof ROUTES;

/**
 * Request/response body types per route (`undefined` = no body). `events`, `pty` and `lanePty` are WebSockets.
 * `hookEvent`/`statusline` take raw JSON objects; `hookEvent` answers 204 except for PermissionRequest.
 */
export interface RouteBodies {
  health: { request: undefined; response: HealthResponse };
  folderAccess: { request: undefined; response: FolderAccessResponse };
  prerequisites: { request: undefined; response: PrerequisitesResponse };
  state: { request: undefined; response: StateSnapshot };
  events: { request: undefined; response: undefined };
  createProject: { request: CreateProjectRequest; response: CreateProjectResponse };
  updateProject: { request: UpdateProjectRequest; response: UpdateProjectResponse };
  /** 200 DeleteProjectResponse when done within ~1 s, else 202 JobAccepted. */
  deleteProject: { request: undefined; response: DeleteProjectResponse | JobAccepted };
  getJob: { request: undefined; response: Job };
  projectDeletePreview: { request: undefined; response: ProjectDeletePreview };
  projectBranches: { request: undefined; response: ListBranchesResponse };
  projectWorktrees: { request: undefined; response: ListWorktreesResponse };
  projectGroups: { request: undefined; response: ListGroupsResponse };
  createGroup: { request: CreateGroupRequest; response: GroupResponse };
  updateGroup: { request: UpdateGroupRequest; response: GroupResponse };
  deleteGroup: { request: undefined; response: DeleteGroupResponse };
  createThread: { request: CreateThreadRequest; response: CreateThreadResponse };
  updateThread: { request: UpdateThreadRequest; response: UpdateThreadResponse };
  openThread: { request: undefined; response: OkResponse };
  trustThread: { request: undefined; response: OkResponse };
  adoptThread: { request: AdoptRequest | undefined; response: OkResponse };
  adoptCheck: { request: undefined; response: AdoptCheckResponse };
  outsideSessions: { request: undefined; response: OutsideSessionsSettings };
  setOutsideSessions: { request: OutsideSessionsRequest; response: OutsideSessionsSettings };
  claudeSettings: { request: undefined; response: ClaudeLaunchSettings };
  usage: { request: undefined; response: UsageSummary };
  usageLimits: { request: undefined; response: UsageLimits };
  setClaudeSettings: { request: ClaudeLaunchSettings; response: ClaudeLaunchSettings };
  takeoverThread: { request: TakeoverRequest; response: TakeoverResponse };
  prompt: { request: PromptRequest; response: PromptResponse };
  interruptThread: { request: undefined; response: OkResponse };
  viewAgent: { request: ViewAgentRequest; response: OkResponse };
  agents: { request: undefined; response: ListAgentsResponse };
  handoffPreview: { request: undefined; response: HandoffPreview };
  handoff: { request: HandoffRequest; response: UpdateThreadResponse };
  undoHandoff: { request: undefined; response: UpdateThreadResponse };
  models: { request: undefined; response: ListModelsResponse };
  setModel: { request: SetModelRequest; response: SetModelResponse };
  fork: { request: ForkThreadRequest; response: ForkThreadResponse };
  deleteThread: { request: DeleteThreadRequest | undefined; response: DeleteThreadResponse };
  renameBranch: { request: RenameBranchRequest; response: UpdateThreadResponse };
  moveWorktree: { request: MoveWorktreeRequest | undefined; response: MoveWorktreeResponse };
  threadDeletePreview: { request: undefined; response: ThreadDeletePreview };
  threadChanges: { request: undefined; response: ThreadChangesResponse };
  threadFolder: { request: undefined; response: ThreadFolderResponse };
  transcript: { request: undefined; response: TranscriptPage };
  media: { request: undefined; response: undefined };
  history: { request: undefined; response: HistorySearchResponse };
  scrollPosition: { request: undefined; response: ScrollPosition };
  scroll: { request: ScrollRequest; response: ScrollPosition };
  pty: { request: undefined; response: undefined };
  threadTerminals: { request: undefined; response: ListTerminalsResponse };
  createTerminal: { request: CreateTerminalRequest | undefined; response: TerminalResponse };
  updateTerminal: { request: UpdateTerminalRequest; response: TerminalResponse };
  deleteTerminal: { request: undefined; response: DeleteTerminalResponse };
  terminalPty: { request: undefined; response: undefined };
  sizeControl: { request: undefined; response: SizeControlResponse };
  giveSizeControl: { request: SizeControlRequest; response: SizeControlResponse };
  lanes: { request: undefined; response: ListLanesResponse };
  laneShell: { request: undefined; response: LaneShellResponse };
  lanePty: { request: undefined; response: undefined };
  decidePermission: { request: PermissionDecisionRequest; response: PermissionDecisionResponse };
  fsList: { request: undefined; response: DirListResponse };
  fsStat: { request: undefined; response: PathStatResponse };
  fsFile: { request: undefined; response: undefined };
  upload: { request: undefined; response: UploadResponse };
  pairingOffer: { request: undefined; response: PairingOffer };
  pairingCancel: { request: undefined; response: OkResponse };
  pairingClaim: { request: PairingClaimRequest; response: PairingClaimResponse };
  pairingPoll: { request: PairingPollRequest; response: PairingPollResponse };
  pairingPending: { request: undefined; response: PairingPendingResponse };
  pairingApprove: { request: undefined; response: PairingDecisionResponse };
  pairingDeny: { request: undefined; response: PairingDecisionResponse };
  devices: { request: undefined; response: ListDevicesResponse };
  revokeDevice: { request: undefined; response: OkResponse };
  hooks: { request: HookIngestRequest; response: HookIngestResponse };
  hookEvent: { request: Record<string, unknown>; response: PermissionHookOutput | undefined };
  statusline: { request: Record<string, unknown>; response: undefined };
}

export type RouteRequest<R extends RouteName> = RouteBodies[R]["request"];
export type RouteResponse<R extends RouteName> = RouteBodies[R]["response"];

/** Fill `:id` (and any other `:param`) in a route path. Values are URI-encoded. */
export function routePath(route: RouteName, params: Record<string, string> = {}): string {
  return ROUTES[route].path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`missing route param :${key} for ${route}`);
    return encodeURIComponent(value);
  });
}
