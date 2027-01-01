import type {
  Agent,
  AgentInfo,
  AuxTerminal,
  Lane,
  PermissionRequest,
  Project,
  Session,
  StateSnapshot,
  Statusline,
  Thread,
  ThreadGroup,
  ThreadWaits,
  TranscriptMessage,
} from "../src";

export const project: Project = {
  id: "prj_01jexample",
  name: "undercut",
  repoPath: "/tmp/repo",
  createdAt: 1_700_000_000_000,
  pinned: false,
};

export const workspace: Project = {
  id: "prj_01jworkspace",
  name: "acme",
  repoPath: "/tmp/acme",
  kind: "workspace",
  createdAt: 1_700_000_000_000,
  pinned: false,
};

export const group: ThreadGroup = {
  id: "grp_01jexample",
  projectId: "prj_01jexample",
  name: "Auth",
  color: "violet",
  order: 0,
  collapsed: false,
  createdAt: 1_700_000_000_000,
};

export const auxTerminal: AuxTerminal = {
  id: "trm_01jexample",
  threadId: "thr_01jexample",
  title: "pnpm dev",
  cwd: "/tmp/wt/thr_01jexample",
  command: "pnpm dev",
  ports: [5173],
  lastExit: { what: "shell", reason: "recovery", at: 1_700_000_000_100 },
  createdAt: 1_700_000_000_000,
};

export const thread: Thread = {
  id: "thr_01jexample",
  projectId: project.id,
  title: "feat-auth",
  kind: "task",
  cwd: "/tmp/wt/thr_01jexample",
  worktreePath: "/tmp/wt/thr_01jexample",
  branch: "ccx/thr_01jexample",
  tmuxWindow: "thr_01jexample",
  status: "idle",
  sessionIds: ["8f9c0e8e-0000-4000-8000-000000000001"],
  activeSessionId: "8f9c0e8e-0000-4000-8000-000000000001",
  groupId: group.id,
  ports: [5173],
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
  forkPointMessageIndex: 3,
  pendingSessionId: "8f9c0e8e-0000-4000-8000-000000000002",
  tmuxWindowId: "@4",
  tmuxPaneId: "%4",
  status: "dormant",
};

export const unmanaged: Thread = {
  ...thread,
  id: "thr_01junmanaged",
  tmuxWindow: "thr_01junmanaged",
  status: "exited",
  exitCode: 0,
  unmanaged: true,
  permissionMode: "auto",
};

/** ADR 0003: claude at the workspace root, no ccx worktree or branch. */
export const workspaceThread: Thread = {
  id: "thr_01jworkspace",
  projectId: workspace.id,
  title: "api + web",
  kind: "task",
  cwd: workspace.repoPath,
  tmuxWindow: "thr_01jworkspace",
  status: "working",
  sessionIds: [],
  pinned: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

export const lane: Lane = {
  id: "lane_0123456789abcdef",
  projectId: workspace.id,
  threadId: workspaceThread.id,
  repo: "/tmp/acme/api",
  branch: "feat/login",
  base: "main",
  worktreePath: "/tmp/acme/.worktrees/api-login",
  head: "a".repeat(40),
  dirty: true,
  updatedAt: 1_700_000_000_700,
};

export const session: Session = {
  id: "8f9c0e8e-0000-4000-8000-000000000001",
  threadId: thread.id,
  transcriptPath: "/tmp/claude/projects/x/8f9c.jsonl",
  cwd: thread.cwd as string,
  startedAt: 1_700_000_000_100,
  source: "startup",
};

export const forkSession: Session = {
  id: "8f9c0e8e-0000-4000-8000-000000000002",
  threadId: fork.id,
  transcriptPath: "",
  cwd: thread.cwd as string,
  startedAt: 1_700_000_000_150,
  source: "fork",
  parentSessionId: session.id,
  parentVia: "fork",
  forkPointMessageUuid: "msg-uuid-3",
  endedAt: 1_700_000_000_900,
  endReason: "other",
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
  agentId: "af8aa349e2b65a5f0",
  agentType: "general-purpose",
  transcriptPath: "/tmp/claude/projects/x/8f9c/subagents/agent-af8aa349e2b65a5f0.jsonl",
};

export const shell: Agent = {
  id: "toolu_02",
  threadId: thread.id,
  sessionId: session.id,
  kind: "shell",
  label: "npm run dev",
  status: "starting",
  startedAt: 1_700_000_000_250,
  backgroundTaskId: "bvyysqwcd",
  outputPath: "/tmp/claude-501/x/8f9c/tasks/bvyysqwcd.output",
  parentAgentId: "af8aa349e2b65a5f0",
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
  inputDigest: "0".repeat(64),
  summary: "rm -rf build",
  createdAt: 1_700_000_000_600,
  expiresAt: 1_700_000_580_600,
  status: "pending",
};

export const deniedPermission: PermissionRequest = {
  ...permission,
  id: "prm_01jdenied",
  toolUseId: "toolu_03",
  status: "denied",
  resolvedAt: 1_700_000_001_000,
  decidedBy: "remote",
  message: "not now",
};

export const messages: TranscriptMessage[] = [
  { kind: "user", uuid: "u1", sessionId: session.id, ts: 1, text: "hi", imageCount: 1 },
  { kind: "thinking", uuid: "u2", parentUuid: "u1", sessionId: session.id, ts: 2, text: "" },
  { kind: "assistant_text", uuid: "u3", parentUuid: "u2", sessionId: session.id, ts: 3, text: "ok", messageId: "m1" },
  {
    kind: "tool_use",
    uuid: "u4",
    parentUuid: "u3",
    sessionId: session.id,
    ts: 4,
    toolUseId: "toolu_01",
    name: "Agent",
    input: { description: "e2e" },
  },
  {
    kind: "tool_result",
    uuid: "u5",
    parentUuid: "u4",
    sessionId: session.id,
    ts: 5,
    toolUseId: "toolu_01",
    content: "launched",
    isError: false,
    launchedAgentId: "af8aa349e2b65a5f0",
    resultStatus: "async_launched",
  },
  { kind: "compact_boundary", uuid: "u6", sessionId: session.id, ts: 6, trigger: "auto", logicalParentUuid: "u5" },
  {
    kind: "system",
    uuid: "u7",
    parentUuid: "u6",
    sessionId: session.id,
    ts: 7,
    subtype: "turn_duration",
    durationMs: 9,
  },
  { kind: "local_command", uuid: "u8", sessionId: session.id, ts: 8, command: "/model", output: "opus" },
  {
    kind: "task_notification",
    uuid: "u9",
    sessionId: session.id,
    ts: 9,
    taskId: "af8aa349e2b65a5f0",
    toolUseId: "toolu_01",
    status: "completed",
    summary: "done",
  },
  {
    kind: "agent_message",
    uuid: "u10",
    sessionId: session.id,
    agentId: "af8aa349e2b65a5f0",
    ts: 10,
    fromAgentId: "af8aa349e2b65a5f0",
    text: "handback",
  },
];

export const waits: ThreadWaits = {
  threadId: thread.id,
  asked: [
    { threadId: fork.id, title: fork.title, state: "working" },
    { threadId: workspaceThread.id, title: workspaceThread.title, state: "needs_user" },
    { threadId: "thr_01jdeleted", title: "Deleted meanwhile", state: "stopped" },
  ],
};

export const state: StateSnapshot = {
  seq: 7,
  projects: [project, workspace],
  threads: [thread, fork, unmanaged, workspaceThread],
  sessions: [session, forkSession],
  agents: [agent, shell],
  statuslines: [statusline],
  permissions: [permission],
  lanes: [lane],
  groups: [group],
  terminals: [auxTerminal],
  waits: [waits],
};

/** A thread that Claude started and Codex goes on with: every optional field of the two. */
export const codexThread: Thread = {
  ...thread,
  id: "thr_01jcodex",
  tmuxWindow: "thr_01jcodex",
  title: "Fix the cart total",
  agent: "codex",
  status: "needs_input",
  sessionIds: ["8f9c0e8e-0000-4000-8000-000000000003", "0198c0de-0000-7000-8000-000000000001"],
  activeSessionId: "0198c0de-0000-7000-8000-000000000001",
  handoff: {
    from: "claude",
    to: "codex",
    at: 1_700_000_000_800,
    state: "failed",
    sessionId: "8f9c0e8e-0000-4000-8000-000000000003",
    error: "Codex ended before it read the text.",
  },
  pendingInput: { kind: "terminal", text: "Codex is asking something in its terminal", since: 1_700_000_000_900 },
  lastExit: { what: "claude", reason: "quit", at: 1_700_000_000_850 },
};

export const handedOverSession: Session = {
  ...session,
  id: "8f9c0e8e-0000-4000-8000-000000000003",
  threadId: codexThread.id,
  endedAt: 1_700_000_000_800,
};

export const codexSession: Session = {
  id: "0198c0de-0000-7000-8000-000000000001",
  threadId: codexThread.id,
  transcriptPath: "/tmp/ccx/codex/history/thr_01jcodex/0198c0de.jsonl",
  cwd: thread.cwd as string,
  startedAt: 1_700_000_000_900,
  source: "startup",
  agent: "codex",
  handoffFrom: handedOverSession.id,
};

export const codexStatusline: Statusline = {
  threadId: codexThread.id,
  model: "gpt-5.5-codex",
  effort: "high",
  agentLimits: [
    { usedPct: 12.5, windowMin: 300, resetsAt: 1_700_010_000_000 },
    { usedPct: 40, windowMin: 10_080 },
  ],
  raw: {},
  updatedAt: 1_700_000_000_950,
};

export const availableAgents: AgentInfo[] = [
  { id: "claude", name: "Claude", ready: true, version: "2.1.152", features: ["chat", "handoff", "viewAgent"] },
  { id: "codex", name: "Codex", ready: false, version: "0.150.0", reason: "Update Codex", features: ["chat"] },
];

/** What a daemon that knows Codex sends, also to the apps that were installed before it. */
export const codexState: StateSnapshot = {
  ...state,
  threads: [...state.threads, codexThread],
  sessions: [...state.sessions, handedOverSession, codexSession],
  statuslines: [...state.statuslines, codexStatusline],
  availableAgents,
};
