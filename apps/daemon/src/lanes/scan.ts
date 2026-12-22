/**
 * Workspace discovery helpers (ADR 0003): child repositories of a workspace folder, and the lanes (linked git
 * worktrees) git lists for them. Read-only: nothing here creates, removes or prunes a worktree.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Lane } from "@ccx/protocol";
import { folderGate } from "../access";
import { letOthersRun } from "../clock";
import type { WorktreeManager } from "../interfaces";

/** Lane id: `lane_` + 16 hex chars of sha256(worktreePath). Stable across restarts; a valid tmux window name. */
export function laneId(worktreePath: string): string {
  return `lane_${createHash("sha256").update(worktreePath).digest("hex").slice(0, 16)}`;
}

/** Shape of a lane id (routes, PTY targets, `ccx attach`). */
export const LANE_ID_RE = /^lane_[0-9a-f]{16}$/;

/**
 * Immediate child directories of `root` that are main git checkouts (`.git` is a directory). A child whose
 * `.git` is a file is a linked worktree or a submodule, i.e. possibly a lane, never a child repo. Sorted.
 */
export function listChildRepos(root: string): string[] {
  // A macOS privacy folder not known to be accessible: never readdir it on the event loop (TCC prompt).
  if (!folderGate().mayTouch(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.sort()) {
    const dir = join(root, name);
    try {
      // A child that is a symlink (e.g. into ~/Desktop): gate on where it points before following it.
      const target = linkTarget(dir);
      if (target !== undefined && !folderGate().mayTouch(target)) continue;
      if (!statSync(dir).isDirectory()) continue;
      if (statSync(join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) out.push(dir);
    } catch {
      // unreadable entry: skip
    }
  }
  return out;
}

/** Where a symlink points (resolved textually, without touching the target); undefined when `path` is no symlink. */
export function linkTarget(path: string): string | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) return undefined;
    return resolve(dirname(path), readlinkSync(path));
  } catch {
    return undefined;
  }
}

/**
 * Where the children of a workspace that are symlinks point (textually, nothing behind them is touched): the folders
 * ccx must be allowed to access before it scans them (folder access probes them like registered paths).
 */
export function childLinkTargets(root: string): string[] {
  if (!folderGate().mayTouch(root)) return [];
  try {
    return readdirSync(root).flatMap((name) => {
      const t = linkTarget(join(root, name));
      return t ? [t] : [];
    });
  } catch {
    return [];
  }
}

/** Child repos of a workspace with their realpaths (symlinked children resolve to where they live). */
export function childRepoPaths(root: string): Array<{ path: string; real: string }> {
  return listChildRepos(root).map((path) => {
    try {
      return { path, real: realpathSync(path) };
    } catch {
      return { path, real: path };
    }
  });
}

/** true when `path` is `dir` or inside it. */
export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

/** A lane as git reports it, before attribution. */
export type ScannedLane = Omit<Lane, "threadId" | "updatedAt">;

/**
 * Lanes of one workspace: every linked worktree (not the main checkout) of every child repo that still exists on
 * disk. `dirty` is filled when `withDirty` (one `git status` per lane). Errors of one child are logged and skipped.
 */
export async function scanWorkspace(
  projectId: string,
  root: string,
  git: Pick<WorktreeManager, "list" | "isDirty">,
  opts: { withDirty?: boolean; log?: (message: string, err?: unknown) => void } = {},
): Promise<ScannedLane[]> {
  const out: ScannedLane[] = [];
  for (const repo of listChildRepos(root)) {
    let worktrees: Awaited<ReturnType<WorktreeManager["list"]>>;
    try {
      worktrees = await git.list(repo);
    } catch (err) {
      opts.log?.(`lanes: git worktree list failed in ${repo}`, err);
      continue;
    }
    const main = worktrees[0];
    for (const wt of worktrees.slice(1)) {
      await letOthersRun();
      if (!folderGate().mayTouch(wt.path)) continue; // in a privacy folder not (yet) accessible: skip this scan
      if (!existsSync(wt.path)) continue; // prunable: the directory was deleted by hand
      const lane: ScannedLane = {
        id: laneId(wt.path),
        projectId,
        repo,
        branch: wt.branch ?? "HEAD",
        worktreePath: wt.path,
        head: wt.head,
        ...(main?.branch ? { base: main.branch } : {}),
      };
      if (opts.withDirty !== false) {
        try {
          lane.dirty = await git.isDirty(wt.path);
        } catch {
          // unknown: leave absent
        }
      }
      out.push(lane);
    }
  }
  return out;
}
