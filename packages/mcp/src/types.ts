/**
 * TEMPORARY — replace with packages/protocol generated types.
 *
 * Hand-written mirror of SPEC §3 so this package can be built before
 * packages/protocol exists. When the protocol codegen lands, keep this file but
 * replace its body with a re-export of the generated module (one-line change).
 *
 * Fields marked "PROPOSED" are not in SPEC §3 yet; see API_CONTRACT.md.
 */

export type ThreadKind = "issue" | "fork" | "task";

export type ThreadStatus = "working" | "needs_input" | "idle" | "done" | "failed";

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  createdAt: string;
  pinned: boolean;
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  kind: ThreadKind;
  parentThreadId?: string | null;
  forkPointMessageUuid?: string | null;
  worktreePath: string;
  branch: string;
  tmuxWindow: string;
  status: ThreadStatus;
  sessionIds: string[];
  activeSessionId: string;
  createdAt: string;
  updatedAt: string;
  /** PROPOSED: short note shown under the tab title (set via set_status_note). */
  statusNote?: string | null;
}

export type AgentKind = "subagent" | "shell";

export interface Agent {
  id: string;
  threadId: string;
  sessionId: string;
  kind: AgentKind;
  label: string;
  status: string;
  startedAt: string;
  endedAt?: string | null;
  transcriptPath?: string | null;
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

export interface CcxEvent {
  type: string;
  threadId: string;
  payload: unknown;
  ts: string;
}

/** Subset of `GET /v1/state` this package relies on. Extra fields are ignored. */
export interface StateSnapshot {
  projects: Project[];
  threads: Thread[];
}

/** Body of `POST /v1/threads`. */
export interface CreateThreadRequest {
  projectId: string;
  title: string;
  kind?: ThreadKind;
  prompt?: string;
  /** Thread that requested the spawn (informational; NOT a fork parent). */
  spawnedByThreadId?: string;
}

/** Body of `POST /v1/threads/:id/fork`. */
export interface ForkThreadRequest {
  title: string;
  prompt?: string;
}

/** Body of `PATCH /v1/threads/:id` (PROPOSED route). */
export interface PatchThreadRequest {
  title?: string;
  /** `null` clears the note. */
  statusNote?: string | null;
}
