/** Entity factories for store tests (and other modules' tests that need persisted rows). */
import type { Agent, PermissionRequest, Project, Session, Statusline, Thread } from "@ccx/protocol";

export const T0 = 1_700_000_000_000;

export function makeProject(over: Partial<Project> = {}): Project {
  const id = over.id ?? "prj_a";
  return { id, name: id, repoPath: `/repos/${id}`, kind: "repo", pinned: false, createdAt: T0, ...over };
}

export function makeThread(over: Partial<Thread> = {}): Thread {
  const id = over.id ?? "thr_a";
  const worktreePath = over.worktreePath ?? `/wt/${id}`;
  return {
    id,
    projectId: "prj_a",
    title: `title ${id}`,
    titleSource: "user",
    kind: "issue",
    cwd: worktreePath,
    worktreePath,
    branch: `ccx/${id}`,
    tmuxWindow: id,
    status: "idle",
    sessionIds: [],
    pinned: false,
    createdAt: T0,
    updatedAt: T0,
    // Derived by the store from the active session (Thread.resumable / canFork).
    resumable: false,
    canFork: false,
    ...over,
  };
}

export function makeSession(over: Partial<Session> = {}): Session {
  const id = over.id ?? "ses_a";
  return {
    id,
    threadId: "thr_a",
    transcriptPath: `/claude/projects/x/${id}.jsonl`,
    cwd: "/wt/thr_a",
    startedAt: T0,
    source: "startup",
    ...over,
  };
}

export function makeAgent(over: Partial<Agent> = {}): Agent {
  return {
    id: "toolu_a",
    threadId: "thr_a",
    sessionId: "ses_a",
    kind: "subagent",
    label: "explore",
    status: "running",
    startedAt: T0,
    ...over,
  };
}

export function makePermission(over: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: "prm_a",
    threadId: "thr_a",
    toolName: "Bash",
    toolInput: { command: "ls" },
    inputDigest: "0".repeat(64),
    status: "pending",
    createdAt: T0,
    expiresAt: T0 + 580_000,
    ...over,
  };
}

export function makeStatusline(over: Partial<Statusline> = {}): Statusline {
  return { threadId: "thr_a", model: "opus", costUsd: 0.5, contextPct: 12, raw: { a: 1 }, updatedAt: T0, ...over };
}
