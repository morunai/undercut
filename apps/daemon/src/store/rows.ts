/** Row shapes as stored in SQLite and their mapping to protocol types (optional fields omitted when NULL). */
import type {
  Agent,
  AgentKind,
  AgentStatus,
  AgentWorkflow,
  AuxTerminal,
  Device,
  LastExit,
  OpenElsewhere,
  PendingInput,
  PermissionDecidedBy,
  PermissionRequest,
  PermissionStatus,
  Project,
  ProjectKind,
  Session,
  SessionLineageVia,
  SessionSource,
  Statusline,
  Thread,
  ThreadGroup,
  ThreadGroupColor,
  ThreadHandoff,
  ThreadIcon,
  ThreadKind,
  ThreadStatus,
  ThreadUnread,
  TitleSource,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import { agentLimits, limitResets, modelInUse } from "../hooks/statusline";
import type { SessionHandoff } from "../interfaces";

export interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  pinned: number;
  created_at: number;
  kind: string;
}

export interface ThreadRow {
  id: string;
  project_id: string;
  title: string;
  kind: string;
  parent_thread_id: string | null;
  fork_point_message_uuid: string | null;
  worktree_path: string;
  branch: string;
  tmux_window: string;
  status: string;
  status_note: string | null;
  active_session_id: string | null;
  pinned: number;
  created_at: number;
  updated_at: number;
  pending_session_id: string | null;
  fork_point_message_index: number | null;
  tmux_window_id: string | null;
  tmux_pane_id: string | null;
  exit_code: number | null;
  permission_mode: string | null;
  awaiting_trust: number;
  unmanaged: number;
  spawned_by: string | null;
  cwd: string | null;
  claude_running: number;
  open_elsewhere: string | null;
  forked_from_thread_id: string | null;
  forked_from_session_id: string | null;
  user_detached: number;
  owns_worktree: number;
  owns_branch: number;
  owned_branch: string | null;
  owned_branch_origin: string | null;
  last_exit: string | null;
  title_source: string;
  group_id: string | null;
  ports: string | null;
  pending_input: string | null;
  icon: string | null;
  unread: string | null;
  agent: string;
  handoff: string | null;
}

export interface TerminalRow {
  id: string;
  thread_id: string;
  title: string;
  user_title: number;
  cwd: string;
  lane_id: string | null;
  command: string | null;
  ports: string;
  exited: number;
  last_exit: string | null;
  created_at: number;
}

function parsePorts(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((p): p is number => Number.isInteger(p) && p > 0 && p < 65536) : [];
  } catch {
    return [];
  }
}

export function toTerminal(r: TerminalRow): AuxTerminal {
  const t: AuxTerminal = {
    id: r.id,
    threadId: r.thread_id,
    title: r.title,
    cwd: r.cwd,
    ports: parsePorts(r.ports),
    createdAt: r.created_at,
  };
  if (r.user_title) t.userTitle = true;
  opt(t, "laneId", r.lane_id);
  opt(t, "command", r.command);
  if (r.exited) t.exited = true;
  if (r.last_exit) {
    try {
      t.lastExit = JSON.parse(r.last_exit) as LastExit;
    } catch {
      // A corrupt value is dropped.
    }
  }
  return t;
}

export interface GroupRow {
  id: string;
  project_id: string;
  name: string;
  color: string;
  sort_order: number;
  collapsed: number;
  created_at: number;
}

export function toGroup(r: GroupRow): ThreadGroup {
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    color: r.color as ThreadGroupColor,
    order: r.sort_order,
    collapsed: bool(r.collapsed),
    createdAt: r.created_at,
  };
}

export interface SessionRow {
  id: string;
  thread_id: string;
  transcript_path: string;
  cwd: string;
  started_at: number;
  source: string;
  parent_session_id: string | null;
  parent_via: string | null;
  parent_candidates: string | null;
  fork_point_message_uuid: string | null;
  ended_at: number | null;
  end_reason: string | null;
  has_messages: number;
  agent: string;
  handoff: string | null;
}

export interface AgentRow {
  id: string;
  thread_id: string;
  session_id: string;
  kind: string;
  label: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  transcript_path: string | null;
  agent_id: string | null;
  background_task_id: string | null;
  parent_agent_id: string | null;
  agent_type: string | null;
  output_path: string | null;
  summary: string | null;
  exit_code: number | null;
  turn_ended_at: number | null;
  workflow: string | null;
  doing: string | null;
}

export interface PermissionRow {
  id: string;
  thread_id: string;
  session_id: string | null;
  tool_name: string;
  tool_input: string;
  status: string;
  message: string | null;
  created_at: number;
  resolved_at: number | null;
  input_digest: string;
  expires_at: number;
  summary: string | null;
  tool_use_id: string | null;
  permission_mode: string | null;
  decided_by: string | null;
}

export interface StatuslineRow {
  thread_id: string;
  model: string | null;
  cost_usd: number | null;
  context_pct: number | null;
  context_tokens: number | null;
  limit_5h_pct: number | null;
  limit_7d_pct: number | null;
  raw: string;
  updated_at: number;
}

/** Copies `value` into `target[key]` unless it is NULL, so optional protocol fields stay absent. */
function opt<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | null | undefined): void {
  if (value !== null && value !== undefined) target[key] = value;
}

const bool = (v: number): boolean => v !== 0;

export interface DeviceRow {
  id: string;
  name: string;
  token_sha256: string;
  created_at: number;
  last_seen_at: number | null;
  login: string | null;
  node: string | null;
}

export function toDevice(r: DeviceRow): Device {
  const d: Device = { id: r.id, name: r.name, createdAt: r.created_at };
  opt(d, "lastSeenAt", r.last_seen_at);
  opt(d, "login", r.login);
  opt(d, "node", r.node);
  return d;
}

/** Agent of a thread or session that names none (Thread.agent). */
export const DEFAULT_AGENT = "claude";

/** The one row of Project.home: a fixed id, so nothing else has to be stored about it. */
export const HOME_PROJECT_ID = "prj_home";

export function toProject(r: ProjectRow): Project {
  return {
    id: r.id,
    name: r.name,
    repoPath: r.repo_path,
    kind: (r.kind || "repo") as ProjectKind,
    pinned: bool(r.pinned),
    createdAt: r.created_at,
    ...(r.id === HOME_PROJECT_ID ? { home: true } : {}),
  };
}

/** `activeHasMessages`: the active session's transcript has messages (Thread.resumable / canFork). */
export function toThread(r: ThreadRow, sessionIds: string[], activeHasMessages = false): Thread {
  const t: Thread = {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    titleSource: (r.title_source || "user") as TitleSource,
    kind: r.kind as ThreadKind,
    cwd: r.cwd || r.worktree_path,
    tmuxWindow: r.tmux_window,
    status: r.status as ThreadStatus,
    pinned: bool(r.pinned),
    sessionIds,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  // Absent = Claude, as it always was.
  if (r.agent !== DEFAULT_AGENT) t.agent = r.agent;
  if (r.handoff) {
    try {
      t.handoff = JSON.parse(r.handoff) as ThreadHandoff;
    } catch {
      // A corrupt value is dropped: no handoff to show or undo.
    }
  }
  // ADR 0003: '' = absent (workspace threads have no ccx worktree or branch).
  if (r.worktree_path) t.worktreePath = r.worktree_path;
  if (r.branch) t.branch = r.branch;
  opt(t, "parentThreadId", r.parent_thread_id);
  opt(t, "groupId", r.group_id);
  const ports = parsePorts(r.ports);
  if (ports.length > 0) t.ports = ports;
  opt(t, "forkedFromThreadId", r.forked_from_thread_id);
  opt(t, "forkedFromSessionId", r.forked_from_session_id);
  if (bool(r.user_detached)) t.userDetached = true;
  if (bool(r.owns_worktree)) t.ownsWorktree = true;
  // The recorded ccx branch is the one checked out now (not after a switch to another branch, or detached).
  if (bool(r.owns_branch) && r.owned_branch !== null && r.owned_branch === r.branch) t.ownsBranch = true;
  opt(t, "forkPointMessageUuid", r.fork_point_message_uuid);
  opt(t, "statusNote", r.status_note);
  opt(t, "activeSessionId", r.active_session_id);
  opt(t, "pendingSessionId", r.pending_session_id);
  opt(t, "forkPointMessageIndex", r.fork_point_message_index);
  opt(t, "tmuxWindowId", r.tmux_window_id);
  opt(t, "tmuxPaneId", r.tmux_pane_id);
  opt(t, "exitCode", r.exit_code);
  opt(t, "permissionMode", r.permission_mode);
  if (bool(r.awaiting_trust)) t.awaitingTrust = true;
  if (bool(r.unmanaged)) t.unmanaged = true;
  if (bool(r.claude_running)) t.claudeRunning = true;
  if (r.open_elsewhere) {
    try {
      t.openElsewhere = JSON.parse(r.open_elsewhere) as OpenElsewhere;
    } catch {
      // A corrupt value is dropped; the next process scan rewrites it.
    }
  }
  if (r.pending_input) {
    try {
      t.pendingInput = JSON.parse(r.pending_input) as PendingInput;
    } catch {
      // A corrupt value is dropped; the needs-input watcher rewrites it.
    }
  }
  if (r.icon) {
    try {
      t.icon = JSON.parse(r.icon) as ThreadIcon;
    } catch {
      // A corrupt value is dropped: the apps derive an icon.
    }
  }
  if (r.unread) {
    try {
      t.unread = JSON.parse(r.unread) as ThreadUnread;
    } catch {
      // A corrupt value is dropped: read.
    }
  }
  opt(t, "spawnedBy", r.spawned_by);
  if (r.last_exit) {
    try {
      t.lastExit = JSON.parse(r.last_exit) as LastExit;
    } catch {
      // A corrupt value is dropped.
    }
  }
  const resumable = r.active_session_id !== null && activeHasMessages;
  t.resumable = resumable;
  t.canFork = resumable;
  return t;
}

export function toSessionHandoff(raw: string | null): SessionHandoff | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as SessionHandoff;
  } catch {
    return undefined; // A corrupt value is dropped.
  }
}

export function toSession(r: SessionRow): Session {
  const s: Session = {
    id: r.id,
    threadId: r.thread_id,
    transcriptPath: r.transcript_path,
    cwd: r.cwd,
    startedAt: r.started_at,
    source: r.source as SessionSource,
  };
  if (r.agent !== DEFAULT_AGENT) s.agent = r.agent;
  opt(s, "handoffFrom", toSessionHandoff(r.handoff)?.fromSessionId);
  opt(s, "parentSessionId", r.parent_session_id);
  opt(s, "parentVia", r.parent_via as SessionLineageVia | null);
  if (r.parent_candidates !== null) s.parentCandidates = JSON.parse(r.parent_candidates) as string[];
  opt(s, "forkPointMessageUuid", r.fork_point_message_uuid);
  opt(s, "endedAt", r.ended_at);
  opt(s, "endReason", r.end_reason);
  if (r.has_messages) s.hasMessages = true;
  return s;
}

export function toAgent(r: AgentRow): Agent {
  const a: Agent = {
    id: r.id,
    threadId: r.thread_id,
    sessionId: r.session_id,
    kind: r.kind as AgentKind,
    label: r.label,
    status: r.status as AgentStatus,
    startedAt: r.started_at,
  };
  opt(a, "endedAt", r.ended_at);
  opt(a, "transcriptPath", r.transcript_path);
  opt(a, "agentId", r.agent_id);
  opt(a, "backgroundTaskId", r.background_task_id);
  opt(a, "parentAgentId", r.parent_agent_id);
  opt(a, "agentType", r.agent_type);
  opt(a, "outputPath", r.output_path);
  opt(a, "summary", r.summary);
  opt(a, "exitCode", r.exit_code);
  opt(a, "turnEndedAt", r.turn_ended_at);
  if (r.workflow !== null) a.workflow = JSON.parse(r.workflow) as AgentWorkflow;
  opt(a, "doing", r.doing);
  return a;
}

export function toPermission(r: PermissionRow): PermissionRequest {
  const p: PermissionRequest = {
    id: r.id,
    threadId: r.thread_id,
    toolName: r.tool_name,
    toolInput: JSON.parse(r.tool_input) as Record<string, unknown>,
    inputDigest: r.input_digest,
    status: r.status as PermissionStatus,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
  opt(p, "sessionId", r.session_id);
  opt(p, "summary", r.summary);
  opt(p, "toolUseId", r.tool_use_id);
  opt(p, "permissionMode", r.permission_mode);
  opt(p, "message", r.message);
  opt(p, "resolvedAt", r.resolved_at);
  opt(p, "decidedBy", r.decided_by as PermissionDecidedBy | null);
  return p;
}

export function toStatusline(r: StatuslineRow): Statusline {
  const s: Statusline = {
    threadId: r.thread_id,
    raw: JSON.parse(r.raw) as Record<string, unknown>,
    updatedAt: r.updated_at,
  };
  opt(s, "model", r.model);
  opt(s, "costUsd", r.cost_usd);
  opt(s, "contextPct", r.context_pct);
  opt(s, "contextTokens", r.context_tokens);
  opt(s, "limit5hPct", r.limit_5h_pct);
  opt(s, "limit7dPct", r.limit_7d_pct);
  Object.assign(s, limitResets(s.raw), modelInUse(s.raw), agentLimits(s.raw));
  return s;
}

/** SQL value or NULL for an optional field. */
export const n = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

/** JSON column encoder: objects only (protocol fields are JSON objects). */
export function jsonObject(v: unknown, what: string): string {
  if (v === null || typeof v !== "object" || Array.isArray(v))
    throw new CcxError("bad_request", `${what} must be a JSON object`);
  return JSON.stringify(v);
}
