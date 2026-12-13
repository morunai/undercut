import type { Agent, PermissionRequest, Project, Session, StateSnapshot, Statusline, Thread } from "../src";

export const project: Project = {
  id: "prj_01jexample",
  name: "undercut",
  repoPath: "/tmp/repo",
  createdAt: 1_700_000_000_000,
  pinned: false,
};

export const thread: Thread = {
  id: "thr_01jexample",
  projectId: project.id,
  title: "feat-auth",
  kind: "task",
  worktreePath: "/tmp/wt/thr_01jexample",
  branch: "ccx/thr_01jexample",
  tmuxWindow: "thr_01jexample",
  status: "idle",
  sessionIds: ["8f9c0e8e-0000-4000-8000-000000000001"],
  activeSessionId: "8f9c0e8e-0000-4000-8000-000000000001",
  pinned: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_500,
};

export const fork: Thread = {
  ...thread,
  id: "thr_01jfork",
  tmuxWindow: "thr_01jfork",
  kind: "fork",
  parentThreadId: thread.id,
  forkPointMessageUuid: "msg-uuid-3",
};

export const session: Session = {
  id: "8f9c0e8e-0000-4000-8000-000000000001",
  threadId: thread.id,
  transcriptPath: "/tmp/claude/projects/x/8f9c.jsonl",
  cwd: thread.worktreePath,
  startedAt: 1_700_000_000_100,
  source: "startup",
};

export const agent: Agent = {
  id: "toolu_01",
  threadId: thread.id,
  sessionId: session.id,
  kind: "subagent",
  label: "e2e",
  status: "interrupted",
  startedAt: 1_700_000_000_200,
  endedAt: 1_700_000_000_300,
};

export const statusline: Statusline = {
  threadId: thread.id,
  model: "opus",
  costUsd: 1.25,
  contextPct: 42,
  raw: { model: { id: "x" } },
  updatedAt: 1_700_000_000_400,
};

export const permission: PermissionRequest = {
  id: "prm_01jexample",
  threadId: thread.id,
  toolName: "Bash",
  toolInput: { command: "rm -rf build" },
  createdAt: 1_700_000_000_600,
  status: "pending",
};

export const state: StateSnapshot = {
  seq: 7,
  projects: [project],
  threads: [thread, fork],
  sessions: [session],
  agents: [agent],
  statuslines: [statusline],
  permissions: [permission],
};
