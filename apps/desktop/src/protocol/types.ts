/**
 * TEMPORARY — replace with packages/protocol generated types.
 *
 * Hand-written mirror of SPEC §3 so the desktop shell can be built before the protocol
 * package exists. Every other module imports protocol types from HERE only, so the swap
 * is a single import change (`@/protocol/types` → `@ccx/protocol`).
 *
 * Anything marked PROPOSED is not in SPEC §3 yet and should be raised on the protocol PR.
 */

export type ISODateString = string;

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  createdAt: ISODateString;
  pinned: boolean;
}

export type ThreadKind = "issue" | "fork" | "task";

export type ThreadStatus = "working" | "needs_input" | "idle" | "done" | "failed";

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  kind: ThreadKind;
  parentThreadId?: string;
  forkPointMessageUuid?: string;
  /** PROPOSED: 1-based index of the fork point in the parent transcript, for the "msg #N" breadcrumb. */
  forkPointMessageIndex?: number;
  worktreePath: string;
  branch: string;
  tmuxWindow: string;
  status: ThreadStatus;
  sessionIds: string[];
  activeSessionId: string;
  createdAt: ISODateString;
  updatedAt: ISODateString;
  /** PROPOSED: short note set via the `set_status_note` MCP tool (SPEC §4.5). */
  statusNote?: string;
}

export type AgentKind = "subagent" | "shell";

/** SPEC §3 leaves `status` untyped; `interrupted` comes from §4.6 recovery. */
export type AgentStatus = "running" | "done" | "failed" | "interrupted";

export interface Agent {
  /** tool_use_id */
  id: string;
  threadId: string;
  sessionId: string;
  kind: AgentKind;
  label: string;
  status: AgentStatus;
  startedAt: ISODateString;
  endedAt?: ISODateString;
  transcriptPath?: string;
}

export interface Statusline {
  threadId: string;
  model: string;
  costUsd: number;
  contextPct: number;
  contextTokens: number;
  limit5hPct: number;
  limit7dPct: number;
  raw: unknown;
}

/** Normalized transcript messages (SPEC §4.3). */
export type NormalizedMessage =
  | { uuid: string; ts: ISODateString; type: "user"; text: string }
  | { uuid: string; ts: ISODateString; type: "assistant"; text: string }
  | { uuid: string; ts: ISODateString; type: "thinking"; text: string }
  | {
      uuid: string;
      ts: ISODateString;
      type: "tool_use";
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      uuid: string;
      ts: ISODateString;
      type: "tool_result";
      toolUseId: string;
      content: string;
      isError: boolean;
    };

/** Permission requests forwarded by the permission hook (SPEC §4.2). */
export interface PermissionRequest {
  id: string;
  threadId: string;
  toolName: string;
  summary: string;
  createdAt: ISODateString;
}

export type PermissionDecision = "allow" | "deny";

/** `GET /v1/state` snapshot. */
export interface DaemonState {
  projects: Project[];
  threads: Thread[];
  agents: Agent[];
  statuslines: Statusline[];
  permissions: PermissionRequest[];
}

/** Events pushed over `WS /v1/events`. SPEC §3: `Event { type, threadId, payload, ts }`. */
export type DaemonEvent =
  | EventOf<"project.upserted", { project: Project }>
  | EventOf<"thread.upserted", { thread: Thread }>
  | EventOf<"thread.deleted", Record<string, never>>
  | EventOf<"agent.upserted", { agent: Agent }>
  | EventOf<"agent.message", { agentId: string; message: NormalizedMessage }>
  | EventOf<"statusline", { statusline: Statusline }>
  | EventOf<"permission.requested", { permission: PermissionRequest }>
  | EventOf<"permission.resolved", { permissionId: string }>;

interface EventOf<T extends string, P> {
  type: T;
  /** Empty string for events not scoped to a thread (e.g. project.upserted). */
  threadId: string;
  payload: P;
  ts: ISODateString;
}

export type DaemonEventType = DaemonEvent["type"];

/** `POST /v1/threads` body. */
export interface CreateThreadRequest {
  projectId: string;
  title?: string;
  prompt?: string;
  kind?: Exclude<ThreadKind, "fork">;
}

/** `POST /v1/threads/:id/fork` body. */
export interface ForkThreadRequest {
  title?: string;
  prompt?: string;
}
