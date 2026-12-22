/**
 * Linked worktrees of repo projects (docs/api-changes-2026-12.md "Branches" → "Worktrees made outside ccx"): every
 * `git worktree list` entry but the project folder, ccx-made or not, with the threads that run in it. Observed only:
 * nothing here creates, moves or removes a worktree. Workspace projects have lanes instead (ADR 0003).
 *
 * - A full pass every `intervalMs` (default 30 s); a debounced pass of one project after a Bash hook that mentions
 *   `worktree`, and after a thread of it is created or deleted.
 * - `project.worktrees {projectId, worktrees}` is published when a project's list changed (the full list).
 * - Folders in a macOS privacy folder that is not accessible are skipped (folderGate).
 */
import { existsSync, realpathSync } from "node:fs";
import type { Project, ProjectWorktree, Thread } from "@ccx/protocol";
import { folderGate } from "../access";
import { letOthersRun } from "../clock";
import { clearCheckoutCache } from "../git/common-dir";
import type { EventBus, Store, Unsubscribe, WorktreeManager } from "../interfaces";

export interface WorktreeTrackerDeps {
  store: Pick<Store, "listProjects" | "getProject" | "listThreads">;
  git: Pick<WorktreeManager, "list" | "isDirty">;
  /** The same for the periodic pass, asking git only when something may have changed (git/watch.ts); default: `git`. */
  watched?: Pick<WorktreeManager, "list" | "isDirty">;
  bus: Pick<EventBus, "publish" | "subscribe">;
  /** Default 30000 ms; 0 disables the timer. */
  intervalMs?: number;
  /** Default 300 ms. */
  debounceMs?: number;
  log?: (message: string, err?: unknown) => void;
}

export class WorktreeTracker {
  private readonly lists = new Map<string, ProjectWorktree[]>();
  private readonly keys = new Map<string, string>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: Unsubscribe | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: WorktreeTrackerDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.bus.subscribe((e) => {
      if (e.type === "project.deleted") {
        this.lists.delete(e.payload.projectId);
        this.keys.delete(e.payload.projectId);
      } else if (e.type === "thread.created") this.schedule(e.payload.thread.projectId);
      else if (e.type === "thread.deleted") {
        for (const [projectId, list] of this.lists) {
          if (list.some((w) => w.threadIds.includes(e.payload.threadId))) this.schedule(projectId);
        }
      }
    });
    const every = this.deps.intervalMs ?? 30_000;
    if (every > 0 && !this.timer) {
      this.timer = setInterval(() => void this.scan(), every);
      this.timer.unref?.();
    }
    void this.scan();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Known worktrees (snapshots), optionally of one project. */
  list(projectId?: string): ProjectWorktree[] {
    if (projectId !== undefined) return this.lists.get(projectId) ?? [];
    return [...this.lists.values()].flat();
  }

  /** A Bash command of a thread that may have added / moved / removed a worktree. */
  observeHook(input: { projectId: string; toolName?: string; command?: string }): void {
    if (input.toolName === "Bash" && input.command && /\bworktree\b/.test(input.command)) {
      clearCheckoutCache();
      this.schedule(input.projectId);
    }
  }

  /** Every repo project once (serialised). Never throws. */
  scan(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        for (const p of this.deps.store.listProjects()) {
          if (this.stopped) return;
          if (p.kind !== "workspace")
            await this.pass(p.id, this.deps.watched).catch((err) => this.deps.log?.("worktrees scan", err));
        }
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** Read one project's worktrees now (GET /v1/projects/:id/worktrees); publishes when the list changed. */
  refresh(projectId: string): Promise<ProjectWorktree[]> {
    return this.pass(projectId);
  }

  private async pass(projectId: string, git = this.deps.git): Promise<ProjectWorktree[]> {
    const project = this.deps.store.getProject(projectId);
    if (!project || project.kind === "workspace") return [];
    const list = await this.read(project, git);
    const key = JSON.stringify(list);
    if (this.keys.get(projectId) !== key) {
      this.keys.set(projectId, key);
      this.lists.set(projectId, list);
      this.deps.bus.publish("project.worktrees", { projectId, worktrees: list });
    }
    return list;
  }

  private schedule(projectId: string): void {
    if (this.stopped) return;
    const prev = this.pending.get(projectId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.pending.delete(projectId);
      this.refresh(projectId).catch((err) => this.deps.log?.("worktrees refresh", err));
    }, this.deps.debounceMs ?? 300);
    t.unref?.();
    this.pending.set(projectId, t);
  }

  private async read(project: Project, git: WorktreeTrackerDeps["git"]): Promise<ProjectWorktree[]> {
    if (!folderGate().mayTouch(project.repoPath) || !existsSync(project.repoPath))
      return this.lists.get(project.id) ?? [];
    const threads = this.deps.store
      .listThreads({ projectId: project.id })
      .filter((t) => !t.unmanaged && t.worktreePath !== undefined)
      .map((t) => ({ t, path: t.worktreePath as string, real: real(t.worktreePath as string) }));
    const out: ProjectWorktree[] = [];
    for (const wt of (await git.list(project.repoPath)).slice(1)) {
      await letOthersRun();
      if (!folderGate().mayTouch(wt.path) || !existsSync(wt.path)) continue;
      const at = real(wt.path);
      const users = threads.filter((u) => u.path === wt.path || (at !== undefined && u.real === at)).map((u) => u.t);
      let dirty: boolean | undefined;
      try {
        dirty = await git.isDirty(wt.path);
      } catch {
        dirty = undefined;
      }
      out.push({
        projectId: project.id,
        path: wt.path,
        ...(wt.branch ? { branch: wt.branch } : {}),
        head: wt.head,
        ...(dirty !== undefined ? { dirty } : {}),
        ownedByCcx: users.some((t: Thread) => t.ownsWorktree === true),
        threadIds: users.map((t) => t.id),
      });
    }
    return out;
  }
}

/** Where a folder really is; undefined when it is gone or must not be touched. */
function real(path: string): string | undefined {
  if (!folderGate().mayTouch(path)) return undefined;
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}
