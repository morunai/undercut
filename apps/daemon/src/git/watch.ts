/**
 * The two questions the lane and worktree trackers repeat every 30 s, answered without git while the answer cannot have
 * changed:
 *
 * - `list` (`git worktree list`): the files it is made of are the same (head.ts: contents, not times, for all but
 *   packed-refs and config). Exact.
 * - `isDirty` (`git status`): times cannot prove that no file changed (a write leaves its folder's time alone, and
 *   looking at every file is what git status does). The file system can: a recursive watch (FSEvents) of the worktree
 *   has reported nothing since the last status, and the index, the commit and the repository's config and excludes are
 *   the same. Not used, so git is asked every time,
 *     - until git status ran once well after the watch was set up: it starts a moment after it was asked for;
 *     - on another volume than the user's home: a network or foreign file system need not report changes;
 *     - with submodules: a commit in one changes only its own git folder;
 *     - other than on macOS.
 *   And git is asked at least every FULL_STATUS_MS, for an event the system dropped or a change to the user's global
 *   excludes.
 *
 * Only for what the apps show. Whoever deletes something asks git itself (delete-plan.ts, WorktreeManager).
 */
import { existsSync, type FSWatcher, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { folderGate } from "../access";
import type { WorktreeInfo, WorktreeManager } from "../interfaces";
import { fileStamp, gitDirs, headBranch, worktreesStamp } from "./head";

export const FULL_STATUS_MS = 5 * 60_000;
/** By then the watches certainly report. */
const WATCHING_MS = 5_000;
/** A worktree nobody asked about for this long is not watched any more. */
const FORGET_MS = 3 * 60_000;

export interface WorktreeWatchDeps {
  git: Pick<WorktreeManager, "list" | "isDirty">;
  now?: () => number;
  log?: (message: string, err?: unknown) => void;
}

interface Watched {
  watcher: FSWatcher;
  /** Something was written in the worktree since the last run started. */
  changed: boolean;
  /** What else git status depends on, as of right before the last run. */
  stamp: string | undefined;
  dirty: boolean;
  /** When the last run started; -Infinity before the first. */
  at: number;
  asked: number;
}

export class WorktreeWatch implements Pick<WorktreeManager, "list" | "isDirty"> {
  private readonly lists = new Map<string, { stamp: string; worktrees: WorktreeInfo[] }>();
  private readonly watched = new Map<string, Watched>();
  /**
   * When the last watch came or went: all watches of a process share one FSEvents stream, which is made anew then, and
   * what happens meanwhile is not reported.
   */
  private restartedAt = 0;
  private stopped = false;

  constructor(private readonly deps: WorktreeWatchDeps) {}

  async list(repo: string): Promise<WorktreeInfo[]> {
    // Before asking: what changes while git runs makes the next stamp differ.
    const stamp = worktreesStamp(repo);
    const last = this.lists.get(repo);
    if (stamp !== undefined && last?.stamp === stamp) return last.worktrees.map((w) => ({ ...w }));
    this.lists.delete(repo);
    const worktrees = await this.deps.git.list(repo);
    if (stamp !== undefined) this.lists.set(repo, { stamp, worktrees: worktrees.map((w) => ({ ...w })) });
    return worktrees;
  }

  async isDirty(path: string): Promise<boolean> {
    const now = this.now();
    this.forget(now);
    const stamp = statusStamp(path);
    const w = this.watched.get(path) ?? this.watch(path);
    if (!w || stamp === undefined) return this.deps.git.isDirty(path);
    w.asked = now;
    const reported = w.at >= this.restartedAt + WATCHING_MS;
    if (reported && !w.changed && w.stamp === stamp && now - w.at < FULL_STATUS_MS) return w.dirty;
    w.changed = false;
    w.stamp = undefined;
    const dirty = await this.deps.git.isDirty(path);
    Object.assign(w, { dirty, stamp, at: now });
    return dirty;
  }

  stop(): void {
    this.stopped = true;
    for (const w of this.watched.values()) w.watcher.close();
    this.watched.clear();
    this.lists.clear();
  }

  private watch(path: string): Watched | undefined {
    if (this.stopped || !canWatch(path)) return undefined;
    try {
      const watcher = watch(path, { recursive: true, persistent: false }, () => {
        w.changed = true;
      });
      const w: Watched = {
        watcher,
        changed: false,
        stamp: undefined,
        dirty: false,
        at: Number.NEGATIVE_INFINITY,
        asked: this.now(),
      };
      watcher.on("error", (err) => {
        this.deps.log?.(`watching ${path} failed`, err);
        this.drop(path, w);
      });
      this.restartedAt = this.now();
      this.watched.set(path, w);
      return w;
    } catch (err) {
      this.deps.log?.(`cannot watch ${path}`, err);
      return undefined;
    }
  }

  private forget(now: number): void {
    for (const [path, w] of this.watched) if (now - w.asked > FORGET_MS) this.drop(path, w);
  }

  private drop(path: string, w: Watched): void {
    w.watcher.close();
    if (this.watched.get(path) === w) this.watched.delete(path);
    this.restartedAt = this.now();
  }

  private now(): number {
    return this.deps.now?.() ?? performance.now();
  }
}

let homeVolume: number | undefined;

function canWatch(path: string): boolean {
  if (process.platform !== "darwin" || !folderGate().mayTouch(path)) return false;
  try {
    homeVolume ??= statSync(homedir()).dev;
    return statSync(path).dev === homeVolume;
  } catch {
    return false;
  }
}

/** What git status of `path` depends on outside the worktree's files; undefined: cannot tell. */
function statusStamp(path: string): string | undefined {
  const dirs = gitDirs(path);
  if (!dirs || existsSync(join(path, ".gitmodules"))) return undefined;
  const branch = headBranch(path);
  if (branch === undefined) return undefined;
  const files = [
    ...["HEAD", "index", "config.worktree", "info/sparse-checkout"].map((name) => join(dirs.own, name)),
    ...["packed-refs", "config", "info/exclude", "info/attributes"].map((name) => join(dirs.common, name)),
    ...(branch === null ? [] : [join(dirs.common, "refs/heads", branch)]),
  ];
  return files.map(fileStamp).join("\n");
}
