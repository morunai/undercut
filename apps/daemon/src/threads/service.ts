/**
 * ThreadService: orchestrates Store + TmuxAdapter + WorktreeManager + EventBus (SPEC §4.1, §4.6).
 *
 * - The store row is written before the tmux window is opened, so a crash in between leaves a
 *   thread that recovery recreates; a failed launch rolls the row (and a fresh worktree) back.
 * - claude only ever runs inside tmux (never as a child of the daemon), with CCX_THREAD_ID,
 *   CCX_DAEMON_URL and CCX_HOME in its env (launch.ts). The token is never put in the env.
 * - Operations on one thread are serialised (KeyedLock); every change publishes an event.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type {
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteThreadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  Project,
  PromptRequest,
  Session,
  StateSnapshot,
  Thread,
  ThreadStatus,
  UpdateThreadRequest,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import { defaultWorktreePath, slugify } from "../git/worktrees";
import type {
  Clock,
  EventBus,
  IdProvider,
  LaunchMode,
  LaunchSpec,
  Store,
  ThreadPatch,
  ThreadService,
  TmuxAdapter,
  WorktreeManager,
} from "../interfaces";
import type { ThreadQueries } from "../store/sqlite";
import { singleLine } from "../text";
import { buildLaunch, DORMANT_PROCESS, dormantCommand, type LaunchContext } from "./launch";
import { KeyedLock } from "./lock";

export interface ThreadServiceDeps {
  store: Store & Pick<ThreadQueries, "activateSession">;
  tmux: TmuxAdapter;
  worktrees: WorktreeManager;
  bus: EventBus;
  ids: IdProvider;
  clock: Clock;
  /** A function when the daemon URL is only known after the server binds (ephemeral ports). */
  launch: LaunchContext | (() => LaunchContext);
  /** Worktrees go to `<root>/<repo-name>/<slug>`; default `<repo>/../.ccx-worktrees/...` (git/worktrees.ts). */
  worktreeRoot?: string;
  log?: (message: string, err?: unknown) => void;
}

const DEFAULT_TITLE = "New thread";

export class DaemonThreadService implements ThreadService {
  private readonly locks = new KeyedLock();
  /** Threads whose window runs the dormant placeholder (recovery) instead of claude. */
  private readonly dormant = new Set<string>();

  constructor(private readonly deps: ThreadServiceDeps) {}

  // -- projects ---------------------------------------------------------------------------------

  async createProject(req: CreateProjectRequest): Promise<CreateProjectResponse & { created: boolean }> {
    const repoPath = await this.repoRoot(req.repoPath);
    const existing = this.deps.store.getProjectByRepoPath(repoPath);
    if (existing) return { project: existing, created: false };
    const project: Project = {
      id: this.deps.ids.newId("project"),
      name: label(req.name) || basename(repoPath),
      repoPath,
      createdAt: this.deps.clock.now(),
      pinned: false,
    };
    // No await between the lookup above and this insert, so concurrent requests cannot both insert.
    this.deps.store.insertProject(project);
    this.deps.bus.publish("project.created", { project });
    return { project, created: true };
  }

  /**
   * Canonical top level of the git work tree containing `path`. A subdirectory registers its
   * repository: otherwise worktrees (`<repo>/../.ccx-worktrees`) would land inside the checkout.
   */
  private async repoRoot(path: string): Promise<string> {
    if (!isAbsolute(path)) throw new CcxError("bad_request", `repoPath must be absolute: ${path}`);
    if (!existsSync(path)) throw new CcxError("not_found", `repository ${path} not found`);
    const top = await this.deps.worktrees.topLevel(realpathSync(path));
    if (!top) throw new CcxError("bad_request", `${path} is not a git repository`);
    return top;
  }

  private async resolveProject(req: CreateThreadRequest): Promise<{ project: Project; created: boolean }> {
    if (req.projectId !== undefined) {
      const project = this.deps.store.getProject(req.projectId);
      if (!project) throw new CcxError("not_found", `project ${req.projectId} not found`);
      return { project, created: false };
    }
    if (req.repoPath === undefined) throw new CcxError("bad_request", "projectId or repoPath is required");
    const name = req.projectName;
    return this.createProject(name === undefined ? { repoPath: req.repoPath } : { repoPath: req.repoPath, name });
  }

  // -- threads ----------------------------------------------------------------------------------

  async createThread(req: CreateThreadRequest): Promise<CreateThreadResponse> {
    const { project } = await this.resolveProject(req);
    const id = this.deps.ids.newId("thread");
    const title = label(req.title) || DEFAULT_TITLE;
    const useWorktree = req.worktree ?? true;
    let worktreePath = project.repoPath;
    let branch: string;
    if (useWorktree) {
      const slug = `${slugify(title, 30)}-${id.slice(-6)}`;
      branch = req.branch ?? `ccx/${slug}`;
      worktreePath = defaultWorktreePath(project.repoPath, slug, this.deps.worktreeRoot);
      await this.deps.worktrees.add(
        project.repoPath,
        branch,
        worktreePath,
        req.baseRef === undefined ? {} : { baseRef: req.baseRef },
      );
    } else {
      if (req.branch !== undefined || req.baseRef !== undefined) {
        throw new CcxError("bad_request", "branch/baseRef require worktree: true");
      }
      branch = await this.currentBranch(project.repoPath);
    }

    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: project.id,
      title,
      kind: req.kind ?? "task",
      worktreePath,
      branch,
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.persistAndLaunch(thread, { kind: "new" }, req.prompt, async () => {
      if (useWorktree) await this.discardWorktree(project.repoPath, worktreePath, branch);
    });
    return { project, thread: created };
  }

  /**
   * Runs under the parent's lock: a concurrent deleteThread(parent) must not decide it owns the
   * worktree (and remove it) while a fork that shares it is being created.
   */
  async forkThread(threadId: string, req: ForkThreadRequest): Promise<ForkThreadResponse> {
    return this.locks.run(threadId, () => this.forkLocked(threadId, req));
  }

  private async forkLocked(threadId: string, req: ForkThreadRequest): Promise<ForkThreadResponse> {
    const parent = this.requireThread(threadId);
    const project = this.requireProject(parent.projectId);
    // TODO(M0): ADR 0001 D4 — preassign the fork's session id (--session-id X, pendingSessionId) and
    // confirm it on SessionStart(source=fork); recovery of a fork whose file never appeared re-forks.
    if (!parent.activeSessionId) {
      throw new CcxError("conflict", `thread ${threadId} has no claude session yet; nothing to fork`);
    }
    const id = this.deps.ids.newId("thread");
    const title = label(req.title) || `${parent.title} (fork)`;
    let worktreePath = parent.worktreePath;
    let branch = parent.branch;
    const ownWorktree = req.worktree === true;
    if (ownWorktree) {
      const slug = `${slugify(title, 30)}-${id.slice(-6)}`;
      branch = req.branch ?? `ccx/${slug}`;
      worktreePath = defaultWorktreePath(project.repoPath, slug, this.deps.worktreeRoot);
      // Same commit as the parent's branch; claude resumes the parent session from the new
      // directory (ADR 0001 D1: no session-file workaround needed).
      await this.deps.worktrees.add(project.repoPath, branch, worktreePath, { baseRef: parent.branch });
    }
    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: parent.projectId,
      title,
      kind: "fork",
      parentThreadId: parent.id,
      worktreePath,
      branch,
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };
    const mode: LaunchMode = { kind: "fork", sessionId: parent.activeSessionId };
    const created = await this.persistAndLaunch(thread, mode, req.prompt, async () => {
      if (ownWorktree) await this.discardWorktree(project.repoPath, worktreePath, branch);
    });
    return { thread: created };
  }

  /** Insert the row, open the window, publish; on a launch failure undo the row and call `undo`. */
  private async persistAndLaunch(
    thread: Thread,
    mode: LaunchMode,
    prompt: string | undefined,
    undo: () => Promise<void>,
  ): Promise<Thread> {
    let spec: LaunchSpec;
    try {
      spec = this.spec(thread, mode, prompt);
    } catch (err) {
      await undo();
      throw err;
    }
    let inserted: Thread;
    try {
      inserted = this.deps.store.insertThread(thread);
    } catch (err) {
      await undo().catch((e) => this.deps.log?.(`rollback of ${thread.id} failed`, e));
      throw err;
    }
    try {
      await this.locks.run(thread.id, async () => {
        await this.deps.tmux.ensureSession();
        await this.deps.tmux.newWindow(thread.tmuxWindow, spec.cwd, spec.env, spec.cmd);
      });
    } catch (err) {
      this.deps.store.deleteThread(thread.id);
      await undo().catch((e) => this.deps.log?.(`rollback of ${thread.id} failed`, e));
      throw err;
    }
    this.deps.bus.publish("thread.created", { thread: inserted }, inserted.id);
    return inserted;
  }

  async sendPrompt(threadId: string, req: PromptRequest): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireThread(threadId);
      if (await this.isRunning(thread)) {
        // TODO(M0): ADR 0001 §3.8 — gate injection on an idle prompt with no dialog open (a bare
        // Enter can approve a pending tool), and the Q10 policy for "/" and "!" prompts.
        await this.deps.tmux.paste(thread.tmuxWindow, req.text, { submit: req.submit ?? true });
        return;
      }
      if (req.submit === false) {
        throw new CcxError("conflict", `thread ${threadId} is not running; open it before pasting without submit`);
      }
      // Dormant or exited: start claude with the prompt as its first message.
      await this.launchInWindow(thread, req.text);
    });
  }

  async openThread(threadId: string): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireThread(threadId);
      if (await this.isRunning(thread)) return;
      await this.launchInWindow(thread, undefined);
    });
  }

  /** (Re)start claude in the thread's window: resume the active session, or a new one if none yet. */
  private async launchInWindow(thread: Thread, prompt: string | undefined): Promise<void> {
    const mode: LaunchMode = thread.activeSessionId
      ? { kind: "resume", sessionId: thread.activeSessionId }
      : { kind: "new" };
    const spec = this.spec(thread, mode, prompt);
    if (!existsSync(spec.cwd)) {
      throw new CcxError("conflict", `worktree ${spec.cwd} of thread ${thread.id} no longer exists`);
    }
    await this.deps.tmux.ensureSession();
    if (await this.deps.tmux.hasWindow(thread.tmuxWindow)) {
      await this.deps.tmux.respawn(thread.tmuxWindow, spec.cwd, spec.env, spec.cmd);
    } else {
      await this.deps.tmux.newWindow(thread.tmuxWindow, spec.cwd, spec.env, spec.cmd);
    }
    this.dormant.delete(thread.id);
  }

  /** true when the window exists, its pane is alive, and it is not a dormant placeholder. */
  private async isRunning(thread: Thread): Promise<boolean> {
    if (this.dormant.has(thread.id)) return false;
    const win = (await this.deps.tmux.listWindows()).find((w) => w.name === thread.tmuxWindow);
    return win !== undefined && !win.paneDead && win.currentCommand !== DORMANT_PROCESS;
  }

  async deleteThread(threadId: string, opts: { force: boolean }): Promise<DeleteThreadResponse> {
    return this.locks.run(threadId, async () => {
      const thread = this.requireThread(threadId);
      const project = this.requireProject(thread.projectId);
      const others = this.deps.store.listThreads({ projectId: project.id }).filter((t) => t.id !== threadId);
      const ownsWorktree =
        thread.worktreePath !== project.repoPath && !others.some((t) => t.worktreePath === thread.worktreePath);
      const ownsBranch = ownsWorktree && !others.some((t) => t.branch === thread.branch);
      const wm = this.deps.worktrees;

      // Checks first: without force, nothing changes if work could be lost.
      if (ownsWorktree && !opts.force) {
        if (existsSync(thread.worktreePath) && (await wm.isRepo(thread.worktreePath))) {
          if (await wm.isDirty(thread.worktreePath)) {
            throw new CcxError("branch_unmerged", `worktree ${thread.worktreePath} has uncommitted changes`);
          }
        }
        if (ownsBranch && !(await this.isMergedOrMissing(project.repoPath, thread.branch))) {
          throw new CcxError("branch_unmerged", `branch ${thread.branch} is not merged`);
        }
      }

      const windowKilled = await this.deps.tmux.killWindow(thread.tmuxWindow);
      let worktreeRemoved = false;
      let branchDeleted = false;
      if (ownsWorktree) {
        worktreeRemoved = await this.ignoreNotFound(() =>
          wm.remove(project.repoPath, thread.worktreePath, { force: opts.force }),
        );
        if (ownsBranch) {
          // Merged-ness was checked above (or force); -D so a merge into a non-HEAD branch counts.
          branchDeleted = await this.ignoreNotFound(() =>
            wm.deleteBranch(project.repoPath, thread.branch, { force: true }),
          );
        }
      }

      const children = this.deps.store.listThreads({ parentThreadId: threadId });
      this.deps.store.deleteThread(threadId);
      this.dormant.delete(threadId);
      this.deps.bus.publish("thread.deleted", { threadId }, threadId);
      for (const child of children) {
        const orphan = this.deps.store.getThread(child.id);
        if (orphan) this.deps.bus.publish("thread.updated", { thread: orphan }, orphan.id);
      }
      return { threadId, windowKilled, worktreeRemoved, branchDeleted };
    });
  }

  /**
   * Only a missing branch counts as "nothing to lose". Any other not_found (e.g. the default branch
   * cannot be determined) must not be read as merged, since the caller deletes with -D: it asks for
   * confirmation (force) instead.
   */
  private async isMergedOrMissing(repo: string, branch: string): Promise<boolean> {
    try {
      return await this.deps.worktrees.isMerged(repo, branch);
    } catch (err) {
      if (!(err instanceof CcxError) || err.code !== "not_found") throw err;
      if (err.message === `branch ${branch} not found`) return true;
      throw new CcxError("branch_unmerged", `cannot tell whether branch ${branch} is merged (${err.message})`);
    }
  }

  /** Runs fn; false if it threw CcxError("not_found") (already gone), true otherwise. */
  private async ignoreNotFound(fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      if (err instanceof CcxError && err.code === "not_found") return false;
      throw err;
    }
  }

  // -- synchronous updates ----------------------------------------------------------------------

  renameThread(threadId: string, title: string): Thread {
    return this.updateThread(threadId, { title });
  }

  setStatusNote(threadId: string, note: string | null): Thread {
    return this.updateThread(threadId, { statusNote: note });
  }

  updateThread(threadId: string, req: UpdateThreadRequest): Thread {
    const patch: ThreadPatch = {};
    if (req.title !== undefined) {
      const title = singleLine(req.title);
      if (!title) throw new CcxError("bad_request", "title must not be empty");
      patch.title = title;
    }
    if (req.statusNote !== undefined)
      patch.statusNote = req.statusNote === null ? null : singleLine(req.statusNote) || null;
    if (Object.keys(patch).length === 0) throw new CcxError("bad_request", "nothing to update");
    const thread = this.deps.store.updateThread(threadId, patch);
    this.deps.bus.publish("thread.updated", { thread }, thread.id);
    return thread;
  }

  setStatus(threadId: string, status: ThreadStatus): Thread {
    const before = this.requireThread(threadId);
    if (before.status === status) return before;
    const thread = this.deps.store.updateThread(threadId, { status });
    this.deps.bus.publish("thread.status", { threadId, status, previousStatus: before.status }, threadId);
    return thread;
  }

  sessionStarted(session: Session): Thread {
    const before = this.requireThread(session.threadId);
    // resume/compact re-announce a known session: keep its original start (sessionIds order).
    const prev = this.deps.store.getSession(session.id);
    const merged: Session = prev
      ? {
          ...session,
          startedAt: prev.startedAt,
          transcriptPath: session.transcriptPath || prev.transcriptPath,
          cwd: session.cwd || prev.cwd,
        }
      : session;
    const thread = this.deps.store.activateSession(merged);
    if (!prev || prev.threadId !== merged.threadId) {
      this.deps.bus.publish("session.started", { session: merged }, merged.threadId);
    }
    if (before.activeSessionId !== thread.activeSessionId || !prev) {
      this.deps.bus.publish("thread.updated", { thread }, thread.id);
    }
    return thread;
  }

  snapshot(): StateSnapshot {
    return this.deps.store.snapshot(this.deps.bus.lastSeq);
  }

  // -- recovery support -------------------------------------------------------------------------

  /** Recreate a missing window as a dormant placeholder (no claude). Used by recovery. */
  async recreateDormant(thread: Thread): Promise<void> {
    await this.locks.run(thread.id, async () => {
      const project = this.deps.store.getProject(thread.projectId);
      const cwd = [thread.worktreePath, project?.repoPath].find((p) => p && isDir(p)) ?? this.launchCtx().home;
      const env = this.spec(thread, { kind: "new" }, undefined).env;
      await this.deps.tmux.newWindow(thread.tmuxWindow, cwd, env, dormantCommand(thread.id));
      this.dormant.add(thread.id);
    });
  }

  markDormant(threadId: string): void {
    this.dormant.add(threadId);
  }

  isDormant(threadId: string): boolean {
    return this.dormant.has(threadId);
  }

  // -- helpers ----------------------------------------------------------------------------------

  private launchCtx(): LaunchContext {
    return typeof this.deps.launch === "function" ? this.deps.launch() : this.deps.launch;
  }

  private spec(thread: Thread, mode: LaunchMode, prompt: string | undefined): LaunchSpec {
    return buildLaunch(this.launchCtx(), thread, mode, prompt);
  }

  private async currentBranch(repo: string): Promise<string> {
    const here = (await this.deps.worktrees.list(repo)).find((w) => sameDir(w.path, repo));
    return here?.branch ?? (await this.deps.worktrees.defaultBranch(repo));
  }

  private async discardWorktree(repo: string, path: string, branch: string): Promise<void> {
    await this.ignoreNotFound(() => this.deps.worktrees.remove(repo, path, { force: true }));
    await this.ignoreNotFound(() => this.deps.worktrees.deleteBranch(repo, branch, { force: true }));
  }

  private requireThread(id: string): Thread {
    const t = this.deps.store.getThread(id);
    if (!t) throw new CcxError("not_found", `thread ${id} not found`);
    return t;
  }

  private requireProject(id: string): Project {
    const p = this.deps.store.getProject(id);
    if (!p) throw new CcxError("not_found", `project ${id} not found`);
    return p;
  }
}

/** Titles/names: single line, no control characters, at most 200 characters. */
function label(s: string | undefined): string {
  return s === undefined ? "" : singleLine(s).slice(0, 200).trim();
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
