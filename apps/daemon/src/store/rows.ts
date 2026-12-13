/** Row shapes as stored in SQLite and their mapping to protocol types (optional fields omitted when NULL). */
import type {
  Agent,
  AgentKind,
  AgentStatus,
  PermissionRequest,
  PermissionStatus,
  Project,
  Session,
  SessionSource,
  Statusline,
  Thread,
  ThreadKind,
  ThreadStatus,
} from "@ccx/protocol";
import { CcxError } from "../errors";

export interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  pinned: number;
  created_at: number;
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
}

export interface SessionRow {
  id: string;
  thread_id: string;
  transcript_path: string;
  cwd: string;
  started_at: number;
  source: string;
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
}

export interface PermissionRow {
  id: string;
  thread_id: string;
  session_id: string | null;
  tool_name: string;
  tool_input: string;
  status: string;
  reason: string | null;
  created_at: number;
  resolved_at: number | null;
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

export function toProject(r: ProjectRow): Project {
  return { id: r.id, name: r.name, repoPath: r.repo_path, pinned: bool(r.pinned), createdAt: r.created_at };
}

export function toThread(r: ThreadRow, sessionIds: string[]): Thread {
  const t: Thread = {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    kind: r.kind as ThreadKind,
    worktreePath: r.worktree_path,
    branch: r.branch,
    tmuxWindow: r.tmux_window,
    status: r.status as ThreadStatus,
    pinned: bool(r.pinned),
    sessionIds,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  opt(t, "parentThreadId", r.parent_thread_id);
  opt(t, "forkPointMessageUuid", r.fork_point_message_uuid);
  opt(t, "statusNote", r.status_note);
  opt(t, "activeSessionId", r.active_session_id);
  return t;
}

export function toSession(r: SessionRow): Session {
  return {
    id: r.id,
    threadId: r.thread_id,
    transcriptPath: r.transcript_path,
    cwd: r.cwd,
    startedAt: r.started_at,
    source: r.source as SessionSource,
  };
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
  return a;
}

export function toPermission(r: PermissionRow): PermissionRequest {
  const p: PermissionRequest = {
    id: r.id,
    threadId: r.thread_id,
    toolName: r.tool_name,
    toolInput: JSON.parse(r.tool_input) as Record<string, unknown>,
    status: r.status as PermissionStatus,
    createdAt: r.created_at,
  };
  opt(p, "sessionId", r.session_id);
  opt(p, "reason", r.reason);
  opt(p, "resolvedAt", r.resolved_at);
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
