/**
 * Which pull requests each thread has (`thread.pullRequests`, StateSnapshot.pullRequests): those of the thread's branch,
 * or of its lanes' branches in a workspace project. Kept in memory only.
 *
 * GitHub is asked once per repository, for all its threads together, and only when there is a reason:
 * - a thread has a branch nobody asked about yet;
 * - Claude pushed or ran `gh pr` (now, and again when its checks have started), or ended a turn;
 * - every PACE_MS (CHECKS_PACE_MS while checks run) as long as one of its threads worked within ACTIVE_MS;
 * - an app connected and an open pull request was last read more than VIEWED_MS ago.
 * A repository nobody works in is left alone, and so is one where only default branches are checked out.
 *
 * No gh, not signed in, no access, offline: nothing is shown or said, and the next try waits longer each time.
 */
import type { PullRequest, Thread, ThreadPullRequests } from "@ccx/protocol";
import { folderGate } from "../access";
import type { BranchGit } from "../git/branches";
import type { Clock, EventBus, Store, Unsubscribe } from "../interfaces";
import type { LaneTracker } from "../lanes";
import {
  byRelevance,
  type FoundPullRequest,
  GhError,
  type GhRunner,
  isDefaultBranch,
  readPullRequests,
} from "./github";

const MINUTE = 60_000;
export const PACE_MS = 5 * MINUTE;
export const CHECKS_PACE_MS = MINUTE;
export const ACTIVE_MS = 120 * MINUTE;
export const VIEWED_MS = 30 * MINUTE;
/** Turns can be short: their end asks at most this often. */
const TURN_MS = MINUTE;
/** GitHub needs a moment after a push; checks need longer to start. */
const PUSH_DELAYS_MS = [3_000, 30_000];
const RETRY_MAX_MS = 60 * MINUTE;

const PUSH_COMMAND = /\bgit\b[\s\S]*\bpush\b|\bgh\b[\s\S]*\bpr\b/;

export interface PullRequestTrackerDeps {
  store: Pick<Store, "listThreads" | "getThread" | "getProject">;
  lanes: Pick<LaneTracker, "list">;
  bus: Pick<EventBus, "publish" | "subscribe">;
  clock: Clock;
  gh: GhRunner;
  git: Pick<BranchGit, "renamedFrom">;
  /** How often it looks whether a repository is due; default 30 s. */
  intervalMs?: number;
  /** After a push; default 3 s, then 30 s. */
  pushDelaysMs?: readonly number[];
  /** Before asking about a new branch or after a turn; default 1 s. */
  settleMs?: number;
  log?: (message: string, err?: unknown) => void;
}

/** A branch a thread works on. `repo`: the repository's main checkout. */
interface Target {
  thread: Thread;
  repo: string;
  branch: string;
}

interface RepoState {
  asked: Set<string>;
  found: Map<string, FoundPullRequest[]>;
  /** When it was last asked; -Infinity: never. */
  at: number;
  failures: number;
  retryAt: number;
  /** By reason; a later one of the same kind replaces it. */
  timers: Map<string, ReturnType<typeof setTimeout>>;
}

export class PullRequestTracker {
  private readonly repos = new Map<string, RepoState>();
  private readonly current = new Map<string, PullRequest[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: Unsubscribe | undefined;
  /** Repositories are asked one after the other. */
  private queue: Promise<void> = Promise.resolve();
  private readonly queued = new Set<string>();
  /** gh cannot be used at all until then. */
  private pausedUntil = 0;
  private pauses = 0;
  private stopped = false;

  constructor(private readonly deps: PullRequestTrackerDeps) {}

  start(): void {
    this.unsubscribe ??= this.deps.bus.subscribe((e) => {
      switch (e.type) {
        case "thread.created":
        case "thread.updated":
          this.branchesMayHaveChanged(e.payload.thread);
          break;
        case "lane.updated":
        case "lane.removed": {
          const thread = e.threadId ? this.deps.store.getThread(e.threadId) : undefined;
          if (thread) this.branchesMayHaveChanged(thread);
          break;
        }
        case "thread.status":
          if (e.payload.previousStatus === "working" && e.payload.status !== "needs_input") {
            this.turnEnded(e.payload.threadId);
          }
          break;
        case "thread.deleted":
          this.current.delete(e.payload.threadId);
          break;
      }
    });
    this.timer ??= setInterval(() => this.tick(), this.deps.intervalMs ?? 30_000);
    this.timer.unref?.();
    this.tick();
  }

  /** Does not wait for a gh that runs: its answer is dropped. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    for (const r of this.repos.values()) for (const t of r.timers.values()) clearTimeout(t);
  }

  /** What was asked for so far is done (tests). */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** Threads that have pull requests (snapshots). */
  list(): ThreadPullRequests[] {
    return [...this.current].map(([threadId, pullRequests]) => ({ threadId, pullRequests }));
  }

  /** An app is about to show the list: read open pull requests again that were read long ago. */
  viewed(): void {
    const now = this.deps.clock.now();
    for (const [repo, state] of this.repos) {
      if (now - state.at >= VIEWED_MS && openPullRequests(state).length > 0) this.enqueue(repo);
    }
  }

  /** PostToolUse Bash of a thread. */
  observeHook(input: { threadId: string; command?: string }): void {
    if (!input.command || !PUSH_COMMAND.test(input.command)) return;
    const thread = this.deps.store.getThread(input.threadId);
    if (!thread) return;
    for (const repo of new Set(this.targetsOf(thread).map((t) => t.repo))) {
      (this.deps.pushDelaysMs ?? PUSH_DELAYS_MS).forEach((delay, i) => {
        this.enqueueIn(repo, delay, `push ${i}`);
      });
    }
  }

  // -- when -----------------------------------------------------------------------------------

  /** One look at which repositories are due (the timer). */
  tick(): void {
    const now = this.deps.clock.now();
    for (const id of this.current.keys()) if (!this.deps.store.getThread(id)) this.current.delete(id);
    for (const [repo, targets] of this.byRepo()) {
      const state = this.repo(repo);
      if (targets.some((t) => !state.asked.has(t.branch))) {
        this.enqueue(repo);
        continue;
      }
      if (!targets.some((t) => t.thread.status === "working" || now - t.thread.updatedAt < ACTIVE_MS)) continue;
      // Everything merged: nothing more happens to it.
      if (targets.every((t) => this.pullRequestOf(t)?.state === "merged")) continue;
      const running = openPullRequests(state).some((pr) => pr.checks === "running");
      if (now - state.at >= (running ? CHECKS_PACE_MS : PACE_MS)) this.enqueue(repo);
    }
  }

  private branchesMayHaveChanged(thread: Thread): void {
    const targets = this.targetsOf(thread);
    this.publish(thread, targets);
    for (const t of targets) {
      if (!this.repo(t.repo).asked.has(t.branch)) this.enqueueIn(t.repo, this.settleMs, "branch");
    }
  }

  private turnEnded(threadId: string): void {
    const thread = this.deps.store.getThread(threadId);
    if (!thread) return;
    for (const repo of new Set(this.targetsOf(thread).map((t) => t.repo))) {
      const wait = this.repo(repo).at + TURN_MS - this.deps.clock.now();
      this.enqueueIn(repo, Math.max(this.settleMs, wait), "turn");
    }
  }

  private get settleMs(): number {
    return this.deps.settleMs ?? 1000;
  }

  private enqueueIn(repo: string, delay: number, reason: string): void {
    if (this.stopped) return;
    const { timers } = this.repo(repo);
    clearTimeout(timers.get(reason));
    const timer = setTimeout(() => {
      timers.delete(reason);
      this.enqueue(repo);
    }, delay);
    timer.unref?.();
    timers.set(reason, timer);
  }

  private enqueue(repo: string): void {
    const now = this.deps.clock.now();
    if (this.stopped || this.queued.has(repo) || now < this.pausedUntil || now < this.repo(repo).retryAt) return;
    this.queued.add(repo);
    this.queue = this.queue.then(async () => {
      this.queued.delete(repo);
      if (!this.stopped) await this.refresh(repo).catch((err) => this.deps.log?.("pull requests not read", err));
    });
  }

  // -- what -----------------------------------------------------------------------------------

  private async refresh(repo: string): Promise<void> {
    const now = this.deps.clock.now();
    const state = this.repo(repo);
    const branches = [...new Set((this.byRepo().get(repo) ?? []).map((t) => t.branch))];
    if (now < this.pausedUntil || branches.length === 0 || !folderGate().mayTouch(repo)) return;
    try {
      const found = await readPullRequests(repo, branches, this.deps);
      if (this.stopped) return;
      state.found = found;
      state.failures = 0;
      this.pauses = 0;
    } catch (err) {
      const wait = (n: number) => Math.min(PACE_MS * 2 ** n, RETRY_MAX_MS);
      if (err instanceof GhError && err.problem === "unavailable") {
        this.pausedUntil = now + wait(this.pauses++);
        return;
      }
      // What was known stays: being offline does not close a pull request.
      state.retryAt = now + wait(state.failures++);
      return;
    }
    state.at = now;
    state.asked = new Set(branches);
    for (const [threadId, targets] of groupBy(this.byRepo().get(repo) ?? [], (t) => t.thread.id)) {
      const thread = targets[0]?.thread;
      if (thread && this.deps.store.getThread(threadId)) this.publish(thread, this.targetsOf(thread));
    }
  }

  private publish(thread: Thread, targets: Target[]): void {
    const byUrl = new Map<string, PullRequest>();
    for (const t of targets) {
      const pr = this.pullRequestOf(t);
      if (pr) byUrl.set(pr.url, pr);
    }
    const next = [...byUrl.values()].sort(byRelevance);
    if (JSON.stringify(next) === JSON.stringify(this.current.get(thread.id) ?? [])) return;
    if (next.length > 0) this.current.set(thread.id, next);
    else this.current.delete(thread.id);
    this.deps.bus.publish("thread.pullRequests", { threadId: thread.id, pullRequests: next }, thread.id);
  }

  private pullRequestOf({ thread, repo, branch }: Target): PullRequest | undefined {
    // A branch name used again: what was merged or closed before the thread began is not its work.
    return this.repos
      .get(repo)
      ?.found.get(branch)
      ?.find((f) => f.closedAt === undefined || f.closedAt >= thread.createdAt || f.atTip)?.pr;
  }

  private targetsOf(thread: Thread): Target[] {
    const project = this.deps.store.getProject(thread.projectId);
    if (!project || thread.unmanaged) return [];
    const at =
      project.kind === "workspace"
        ? this.deps.lanes
            .list({ threadId: thread.id })
            .filter((l) => l.branch !== "HEAD")
            .map((l) => ({ repo: l.repo, branch: l.branch }))
        : thread.branch
          ? [{ repo: project.repoPath, branch: thread.branch }]
          : [];
    return at.filter((t) => !isDefaultBranch(t.repo, t.branch)).map((t) => ({ thread, ...t }));
  }

  private byRepo(): Map<string, Target[]> {
    return groupBy(
      this.deps.store.listThreads().flatMap((t) => this.targetsOf(t)),
      (t) => t.repo,
    );
  }

  private repo(path: string): RepoState {
    let state = this.repos.get(path);
    if (!state) {
      state = {
        asked: new Set(),
        found: new Map(),
        at: Number.NEGATIVE_INFINITY,
        failures: 0,
        retryAt: 0,
        timers: new Map(),
      };
      this.repos.set(path, state);
    }
    return state;
  }
}

function openPullRequests(state: RepoState): PullRequest[] {
  return [...state.found.values()].flatMap((list) =>
    list.map((f) => f.pr).filter((pr) => pr.state === "open" || pr.state === "draft"),
  );
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) out.set(key(item), [...(out.get(key(item)) ?? []), item]);
  return out;
}
