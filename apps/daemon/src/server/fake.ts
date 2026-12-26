/** Recording fakes for server tests (no store, tmux or git). */
import type {
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteProjectResponse,
  DeleteThreadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  HookIngestRequest,
  HookIngestResponse,
  ListBranchesResponse,
  ListWorktreesResponse,
  MoveWorktreeResponse,
  PermissionDecisionRequest,
  PermissionRequest,
  Project,
  PromptRequest,
  Session,
  SetModelResponse,
  StateSnapshot,
  Thread,
  ThreadDeletePreview,
  ThreadIconSetBy,
  ThreadStatus,
  UpdateProjectRequest,
  UpdateThreadRequest,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type {
  EventBus,
  HookIngest,
  PermissionBroker,
  PermissionOutcome,
  PermissionRequestInput,
  SpawnOrigin,
  ThreadService,
} from "../interfaces";
import type { ModelChoice } from "../tmux/inject";

export const fakeProject: Project = {
  id: "prj_01test",
  name: "repo",
  repoPath: "/tmp/repo",
  createdAt: 1_700_000_000_000,
  pinned: false,
};

export function fakeThread(id: string, extra: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: fakeProject.id,
    title: id,
    kind: "task",
    worktreePath: `/tmp/wt/${id}`,
    branch: `ccx/${id}`,
    tmuxWindow: id,
    status: "idle",
    sessionIds: [],
    pinned: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...extra,
  };
}

export type Call = { method: string; args: unknown[] };

/** ThreadService fake: keeps threads in a Map, records calls, publishes events like the real one. */
export class FakeThreadService implements ThreadService {
  readonly calls: Call[] = [];
  readonly threads = new Map<string, Thread>();
  /** When set, the next call throws it (then clears). */
  failNext: unknown;
  private n = 0;

  constructor(private readonly bus: EventBus) {}

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failNext !== undefined) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
  }

  private get(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new CcxError("not_found", `thread ${id} not found`);
    return t;
  }

  async createProject(req: CreateProjectRequest): Promise<CreateProjectResponse & { created: boolean }> {
    this.record("createProject", req);
    if (req.repoPath === fakeProject.repoPath) return { project: fakeProject, created: false };
    const project: Project = { ...fakeProject, id: `prj_${++this.n}`, repoPath: req.repoPath, name: req.name ?? "p" };
    this.bus.publish("project.created", { project });
    return { project, created: true };
  }

  async createThread(req: CreateThreadRequest, origin?: SpawnOrigin): Promise<CreateThreadResponse> {
    this.record("createThread", req, ...(origin?.spawnedBy ? [origin] : []));
    const thread = fakeThread(`thr_${++this.n}`, { title: req.title ?? "untitled", kind: req.kind ?? "task" });
    this.threads.set(thread.id, thread);
    this.bus.publish("thread.created", { thread }, thread.id);
    return { project: fakeProject, thread };
  }

  async forkThread(threadId: string, req: ForkThreadRequest, origin?: SpawnOrigin): Promise<ForkThreadResponse> {
    this.record("forkThread", threadId, req, ...(origin?.spawnedBy ? [origin] : []));
    const parent = this.get(threadId);
    const thread = fakeThread(`thr_${++this.n}`, {
      kind: "fork",
      parentThreadId: parent.id,
      title: req.title ?? "fork",
    });
    this.threads.set(thread.id, thread);
    this.bus.publish("thread.created", { thread }, thread.id);
    return { thread };
  }

  async sendPrompt(threadId: string, req: PromptRequest): Promise<void> {
    this.record("sendPrompt", threadId, req);
    this.get(threadId);
  }

  async interruptThread(threadId: string): Promise<void> {
    this.record("interruptThread", threadId);
    this.get(threadId);
  }

  async viewAgent(threadId: string, agentId?: string): Promise<void> {
    this.record("viewAgent", threadId, agentId);
    this.get(threadId);
  }

  async chooseModel(threadId: string, choice: ModelChoice): Promise<SetModelResponse> {
    this.record("chooseModel", threadId, choice);
    this.get(threadId);
    return { applied: true };
  }

  async deleteThread(threadId: string, opts: { force: boolean }): Promise<DeleteThreadResponse> {
    this.record("deleteThread", threadId, opts);
    this.get(threadId);
    this.threads.delete(threadId);
    this.bus.publish("thread.deleted", { threadId }, threadId);
    return { threadId, windowKilled: true, worktreeRemoved: true, branchDeleted: opts.force };
  }

  async listProjectBranches(
    projectId: string,
    query: { q?: string; title?: string; limit?: number },
  ): Promise<ListBranchesResponse> {
    this.record("listProjectBranches", projectId, query);
    return { projectId, branches: [], truncated: false };
  }

  async listProjectWorktrees(projectId: string): Promise<ListWorktreesResponse> {
    this.record("listProjectWorktrees", projectId);
    return { projectId, worktrees: [] };
  }

  async renameBranch(threadId: string, name: string): Promise<Thread> {
    this.record("renameBranch", threadId, name);
    return { ...this.get(threadId), branch: name };
  }

  async moveWorktree(threadId: string, name?: string): Promise<MoveWorktreeResponse> {
    this.record("moveWorktree", threadId, name);
    const thread = this.get(threadId);
    return { thread, from: "/a", to: "/b", moved: true };
  }

  async previewDeleteThread(threadId: string, opts: { force: boolean }): Promise<ThreadDeletePreview> {
    this.record("previewDeleteThread", threadId, opts);
    const t = this.get(threadId);
    return {
      threadId,
      title: t.title,
      kind: t.kind,
      closesTab: true,
      processes: [{ pid: 1, what: "shell", command: "zsh" }],
      mainRepoTouched: false,
      conversationKept: false,
      requiresForce: false,
      childrenMovedToTopLevel: [],
    };
  }

  updateProject(projectId: string, req: UpdateProjectRequest): Project {
    this.record("updateProject", projectId, req);
    if (projectId !== fakeProject.id) throw new CcxError("not_found", `project ${projectId} not found`);
    const project: Project = { ...fakeProject, ...(req.name ? { name: req.name } : {}) };
    this.bus.publish("project.updated", { project });
    return project;
  }

  async deleteProject(
    projectId: string,
    opts: { force: boolean; onProgress?: (p: { done: number; total: number; current?: string }) => void },
  ): Promise<DeleteProjectResponse> {
    this.record("deleteProject", projectId, opts);
    if (projectId !== fakeProject.id) throw new CcxError("not_found", `project ${projectId} not found`);
    if (this.threads.size > 0 && !opts.force) throw new CcxError("conflict", "project still has threads");
    const threads: DeleteThreadResponse[] = [];
    for (const id of [...this.threads.keys()]) threads.push(await this.deleteThread(id, { force: false }));
    this.bus.publish("project.deleted", { projectId });
    return { projectId, repoPath: fakeProject.repoPath, threads, keptPaths: [] };
  }

  renameThread(threadId: string, title: string): Thread {
    this.record("renameThread", threadId, title);
    return this.update(threadId, { title });
  }

  setStatusNote(threadId: string, note: string | null): Thread {
    this.record("setStatusNote", threadId, note);
    return this.update(threadId, note === null ? {} : { statusNote: note });
  }

  updateThread(threadId: string, req: UpdateThreadRequest, by: ThreadIconSetBy = "user"): Thread {
    this.record("updateThread", threadId, req, by);
    const { statusNote, ...rest } = this.get(threadId);
    const base = req.statusNote === null ? rest : { ...rest, statusNote };
    const thread: Thread = {
      ...base,
      ...(req.title === undefined ? {} : { title: req.title }),
      ...(typeof req.statusNote === "string" ? { statusNote: req.statusNote } : {}),
      ...(typeof req.icon === "string" ? { icon: { kind: req.icon, setBy: by } } : {}),
    };
    if (thread.statusNote === undefined) delete thread.statusNote;
    this.threads.set(threadId, thread);
    this.bus.publish("thread.updated", { thread }, threadId);
    return thread;
  }

  sessionStarted(session: Session): Thread {
    this.record("sessionStarted", session);
    return this.update(session.threadId, { activeSessionId: session.id });
  }

  setStatus(threadId: string, status: ThreadStatus): Thread {
    this.record("setStatus", threadId, status);
    const thread = this.update(threadId, { status });
    this.bus.publish("thread.status", { threadId, status }, threadId);
    return thread;
  }

  async openThread(threadId: string): Promise<void> {
    this.record("openThread", threadId);
  }

  snapshot(): StateSnapshot {
    this.record("snapshot");
    return {
      seq: this.bus.lastSeq,
      projects: [fakeProject],
      threads: [...this.threads.values()],
      sessions: [],
      agents: [],
      statuslines: [],
      permissions: [],
    };
  }

  private update(id: string, patch: Partial<Thread>): Thread {
    const thread = { ...this.get(id), ...patch };
    this.threads.set(id, thread);
    return thread;
  }
}

export class FakeHookIngest implements HookIngest {
  readonly received: HookIngestRequest[] = [];
  async ingest(req: HookIngestRequest): Promise<HookIngestResponse> {
    this.received.push(req);
    return { ok: true };
  }
}

/** Records decisions; the hook-side lifecycle methods are inert stubs (permissions track owns the real one). */
export class FakePermissionBroker implements PermissionBroker {
  readonly decisions: Array<{ id: string; req: PermissionDecisionRequest }> = [];
  private record(id: string, threadId = "thr_1"): PermissionRequest {
    return {
      id,
      threadId,
      toolName: "Bash",
      toolInput: {},
      inputDigest: "0".repeat(64),
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_580_000,
      status: "pending",
    };
  }
  create(input: PermissionRequestInput): PermissionRequest {
    return this.record("prm_fake", input.threadId);
  }
  async awaitOutcome(permissionId: string): Promise<PermissionOutcome> {
    return { permission: { ...this.record(permissionId), status: "expired", decidedBy: "daemon" }, output: {} };
  }
  decide(permissionId: string, req: PermissionDecisionRequest): PermissionRequest {
    this.decisions.push({ id: permissionId, req });
    return { ...this.record(permissionId), status: req.decision === "allow" ? "allowed" : "denied" };
  }
  cancel(): PermissionRequest | undefined {
    return undefined;
  }
  cancelForSession(): PermissionRequest[] {
    return [];
  }
  expireDue(): PermissionRequest[] {
    return [];
  }
  notePreToolUse(): void {}
}
