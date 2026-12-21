/**
 * Keeps Thread.branch current when the branch of a thread's worktree changes under it (`git branch -m`, `git switch`,
 * `git checkout -b`, a detached HEAD), by Claude or by the user:
 *
 * - right after a PostToolUse Bash hook whose command mentions `git … branch|switch|checkout` (debounced per thread),
 * - and a cheap periodic HEAD read (git/head.ts; git itself only where that cannot tell) of the threads that have a
 *   worktree of their own (repo projects, linked worktrees; skipped for folders that are not accessible). Workspace projects are covered by lanes (ADR 0003).
 *
 * The change itself (and what it means for ownership) is ThreadService.syncBranch (threads/branches.ts).
 */
import { letOthersRun } from "../clock";
import type { Store } from "../interfaces";

export interface BranchTrackerDeps {
  store: Pick<Store, "listThreads" | "getThread" | "getProject">;
  /** ThreadService.syncBranch. */
  sync: (threadId: string) => Promise<unknown>;
  /** Periodic scan; default 15000 ms; 0 disables the timer. */
  intervalMs?: number;
  /** Delay after a matching hook; default 300 ms. */
  debounceMs?: number;
  log?: (message: string, err?: unknown) => void;
}

/** A Bash command that may change the checked-out branch. */
const BRANCH_COMMAND = /\bgit\b[\s\S]*\b(branch|switch|checkout|worktree|rebase|stash|reset)\b/;

export class BranchTracker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: BranchTrackerDeps) {}

  start(): void {
    this.stopped = false;
    const every = this.deps.intervalMs ?? 15_000;
    if (every > 0 && !this.timer) {
      this.timer = setInterval(() => void this.scan(), every);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    await this.running?.catch(() => undefined);
  }

  /** PostToolUse hook of a thread (hooks/ingest.ts): a git branch command → re-read that thread's branch soon. */
  observeHook(input: { threadId: string; toolName?: string; command?: string }): void {
    if (this.stopped || input.toolName !== "Bash" || !input.command || !BRANCH_COMMAND.test(input.command)) return;
    const prev = this.pending.get(input.threadId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.pending.delete(input.threadId);
      this.deps.sync(input.threadId).catch((err) => this.deps.log?.("branch sync failed", err));
    }, this.deps.debounceMs ?? 300);
    timer.unref?.();
    this.pending.set(input.threadId, timer);
  }

  /** One pass over the threads with a worktree of their own. Serialised; never throws. */
  scan(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        for (const id of this.worktreeThreads()) {
          if (this.stopped) return;
          await this.deps.sync(id).catch((err) => this.deps.log?.("branch sync failed", err));
          await letOthersRun();
        }
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private worktreeThreads(): string[] {
    const repoOf = new Map<string, string | undefined>();
    const out: string[] = [];
    for (const t of this.deps.store.listThreads()) {
      if (t.unmanaged || !t.worktreePath) continue;
      if (!repoOf.has(t.projectId)) {
        const p = this.deps.store.getProject(t.projectId);
        repoOf.set(t.projectId, p && p.kind !== "workspace" ? p.repoPath : undefined);
      }
      const repo = repoOf.get(t.projectId);
      if (repo !== undefined && t.worktreePath !== repo) out.push(t.id);
    }
    return out;
  }
}
