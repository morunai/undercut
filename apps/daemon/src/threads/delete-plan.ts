/**
 * What deleting a thread does to its worktree folder and branch (docs/api-changes-2026-12.md "Branches" → "Delete").
 *
 * The client shows one confirmation with two checkboxes ("Remove the folder", "Delete the branch"); the daemon takes
 * the explicit choices and fills the absent ones with defaults:
 *   removeWorktree = owned && clean && not shared && still the checkout ccx made
 *   deleteBranch   = owned && merged (into the default branch, or its upstream is gone) && the worktree is removed
 * Rules: a folder / branch ccx did not create is never removed / deleted (asking for it is 400); removing a dirty
 * worktree needs discardChanges (409 `worktree_dirty`); deleting an unmerged owned branch is allowed when asked for.
 * `force` (legacy) = all three true, applied to what ccx owns only. Reads git; changes nothing.
 */
import { existsSync, realpathSync } from "node:fs";
import type { DeleteBranchPlan, DeleteLanePlan, DeleteWorktreePlan, Lane, Project, Thread } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import type { BranchGit } from "../git/branches";
import type { WorktreeManager } from "../interfaces";

export interface DeleteChoices {
  removeLanes?: readonly string[];
  deleteLaneBranches?: readonly string[];
  removeWorktree?: boolean;
  deleteBranch?: boolean;
  discardChanges?: boolean;
  /** Legacy: all three true (for what ccx owns). */
  force?: boolean;
}

export interface DeletePlan {
  worktree?: DeleteWorktreePlan;
  /** Workspace threads: their lanes (planLaneDeletes). */
  lanes?: DeleteLanePlan[];
  branch?: DeleteBranchPlan;
  /** A fork sharing the worktree that takes it over. */
  heir?: Thread;
  /** The delete with these choices is refused with this error (nothing changes then). */
  blocked?: CcxError;
  needsForce: boolean;
  /** Remove the worktree with `--force` (its uncommitted changes are discarded). */
  discard: boolean;
}

export interface DeletePlanDeps {
  worktrees: WorktreeManager;
  git: BranchGit;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export async function planThreadDelete(
  deps: DeletePlanDeps,
  thread: Thread,
  project: Project,
  others: readonly Thread[],
  choices: DeleteChoices,
): Promise<DeletePlan> {
  const force = choices.force === true;
  const wantRemove = choices.removeWorktree ?? (force ? true : undefined);
  const wantDelete = choices.deleteBranch ?? (force ? true : undefined);
  const discard = choices.discardChanges ?? force;
  const path = thread.worktreePath || undefined;
  const branchName = thread.branch || undefined;
  const refuse = (error: CcxError, plan: Omit<DeletePlan, "needsForce" | "discard" | "blocked">): DeletePlan => ({
    ...plan,
    blocked: error,
    needsForce: true,
    discard,
  });

  // ADR 0003: a workspace thread owns nothing on disk (no ccx worktree; lanes are observed only).
  if (project.kind === "workspace" || !path) {
    if (!force && (wantRemove === true || wantDelete === true)) {
      return refuse(new CcxError("bad_request", "this thread has no worktree or branch of its own"), {});
    }
    return { needsForce: false, discard };
  }

  const ownsWorktree = !thread.unmanaged && thread.ownsWorktree === true && path !== project.repoPath;
  const ownsBranch = ownsWorktree && thread.ownsBranch === true && branchName !== undefined;
  const sharers = others.filter((t) => t.worktreePath === path);
  const branchSharers = branchName ? others.filter((t) => t.branch === branchName && t.worktreePath !== path) : [];

  const keepWorktree = (reason: DeleteWorktreePlan["reason"], reasonText: string, extra = {}): DeleteWorktreePlan => ({
    path,
    action: "keep",
    reason,
    owned: ownsWorktree,
    defaultChecked: false,
    reasonText,
    ...extra,
  });
  const keepBranch = (
    reason: DeleteBranchPlan["reason"],
    reasonText: string,
    extra: Partial<DeleteBranchPlan> = {},
  ): DeleteBranchPlan | undefined =>
    branchName
      ? { name: branchName, action: "keep", reason, owned: ownsBranch, defaultChecked: false, reasonText, ...extra }
      : undefined;
  const withBranch = (b: DeleteBranchPlan | undefined) => (b ? { branch: b } : {});

  // Never remove what ccx did not create.
  if (!force && wantRemove === true && !ownsWorktree) {
    return refuse(new CcxError("bad_request", `ccx did not create ${path}: it is never removed`), {});
  }
  if (!force && wantDelete === true && !ownsBranch) {
    return refuse(
      new CcxError(
        "bad_request",
        branchName ? `ccx did not create branch ${branchName}: it is never deleted` : "this thread has no branch",
      ),
      {},
    );
  }

  if (path === project.repoPath) {
    return {
      needsForce: false,
      discard,
      worktree: keepWorktree("main_repo", "The project folder is never touched."),
      ...withBranch(keepBranch("not_owned", `Branch ${branchName} belongs to the project folder and stays.`)),
    };
  }
  if (!ownsWorktree) {
    return {
      needsForce: false,
      discard,
      worktree: keepWorktree("not_owned", "ccx did not create this folder, so it stays."),
      ...withBranch(keepBranch("not_owned", `ccx did not create branch ${branchName}, so it stays.`)),
    };
  }
  if (sharers.length > 0) {
    const heir = sharers[0] && !sharers[0].ownsWorktree ? sharers[0] : undefined;
    const plan = {
      worktree: keepWorktree("shared", `Another thread (${sharers.map((t) => t.title).join(", ")}) uses this folder.`, {
        sharedWith: sharers.map((t) => t.id),
      }),
      ...withBranch(keepBranch("shared", `Branch ${branchName} stays with the thread that keeps the folder.`)),
      ...(heir ? { heir } : {}),
    };
    if (!force && (wantRemove === true || wantDelete === true)) {
      return refuse(new CcxError("conflict", `${path} is still used by another thread`), plan);
    }
    return { ...plan, needsForce: false, discard };
  }

  await folderGate().require(path);
  // The checkout must still be a linked worktree of this repository on the recorded branch (Thread.branch is kept
  // current, so a switch inside it counts as its branch). Anything else there now is kept, even with force.
  if (!(await sameCheckout(deps.worktrees, project.repoPath, path, branchName))) {
    const plan = {
      worktree: keepWorktree("changed", "This folder is no longer the checkout ccx made, so it stays."),
      ...withBranch(keepBranch("worktree_kept", `Branch ${branchName} stays with the folder.`)),
    };
    if (!force && wantRemove === true) {
      return refuse(new CcxError("conflict", `${path} is no longer the worktree ccx made: it is kept`), plan);
    }
    return { ...plan, needsForce: false, discard };
  }

  const dirtyFiles = existsSync(path) ? await deps.git.dirtyCount(path) : 0;
  const defaultRemove = dirtyFiles === 0;
  const remove = wantRemove ?? defaultRemove;

  // The branch: only the owned one (Thread.ownsBranch: the ccx branch is the one checked out) can go.
  let merged: boolean | undefined;
  let aheadBy: number | undefined;
  if (ownsBranch && branchName) ({ merged, aheadBy } = await mergeState(deps, project.repoPath, branchName));
  const branchFacts = {
    ...(merged !== undefined ? { merged } : {}),
    ...(aheadBy !== undefined ? { aheadBy } : {}),
  };
  const defaultDelete = ownsBranch && merged === true && defaultRemove && branchSharers.length === 0;
  const del = ownsBranch && branchSharers.length === 0 && (wantDelete ?? (merged === true && remove));

  const worktree: DeleteWorktreePlan = remove
    ? {
        path,
        action: "remove",
        owned: true,
        defaultChecked: defaultRemove,
        dirtyFiles,
        reasonText:
          dirtyFiles > 0
            ? `The folder is removed and its ${plural(dirtyFiles, "uncommitted change")} discarded.`
            : "ccx created this folder for the thread; it is removed (nothing uncommitted).",
      }
    : {
        path,
        action: "keep",
        reason: wantRemove === false ? "kept" : "dirty",
        owned: true,
        defaultChecked: defaultRemove,
        dirtyFiles,
        reasonText:
          wantRemove === false
            ? "The folder stays (you chose to keep it)."
            : `The folder stays: it has ${plural(dirtyFiles, "uncommitted change")}.`,
      };

  let branch: DeleteBranchPlan | undefined;
  if (branchName) {
    if (!ownsBranch) {
      branch = keepBranch(
        "not_owned",
        `ccx did not create branch ${branchName} (an existing branch, or one switched to), so it stays.`,
      );
    } else if (branchSharers.length > 0) {
      branch = keepBranch("shared", `Another thread is on branch ${branchName}.`, branchFacts);
    } else if (del && remove) {
      branch = {
        name: branchName,
        action: "delete",
        owned: true,
        defaultChecked: defaultDelete,
        ...branchFacts,
        reasonText:
          merged === true
            ? `Branch ${branchName} is merged; it is deleted.`
            : `Branch ${branchName} is deleted${aheadBy ? ` with ${plural(aheadBy, "commit")} that are not merged` : ""}.`,
      };
    } else if (!remove) {
      branch = keepBranch("worktree_kept", `Branch ${branchName} stays checked out in the kept folder.`, {
        defaultChecked: defaultDelete,
        ...branchFacts,
      });
    } else if (wantDelete === false) {
      branch = keepBranch("kept", `Branch ${branchName} stays (you chose to keep it).`, {
        defaultChecked: defaultDelete,
        ...branchFacts,
      });
    } else {
      branch = keepBranch(
        "unmerged",
        aheadBy
          ? `Branch ${branchName} stays: ${plural(aheadBy, "commit")} not merged.`
          : `Branch ${branchName} stays: it could not be shown to be merged.`,
        { defaultChecked: defaultDelete, ...branchFacts },
      );
    }
  }

  const plan = { worktree, ...withBranch(branch) };
  if (remove && dirtyFiles > 0 && !discard) {
    return refuse(
      new CcxError(
        "worktree_dirty",
        `${path} has ${plural(dirtyFiles, "uncommitted change")}: keep the folder, or discard them (discardChanges)`,
      ),
      {
        worktree: { ...worktree, action: "keep", reason: "dirty" },
        ...withBranch(
          branch && branch.action === "delete" ? { ...branch, action: "keep", reason: "worktree_kept" } : branch,
        ),
      },
    );
  }
  if (!force && wantDelete === true && ownsBranch && !remove) {
    return refuse(
      new CcxError(
        "conflict",
        `branch ${branchName} stays checked out in the kept folder ${path}: remove the folder too`,
      ),
      plan,
    );
  }
  return { ...plan, needsForce: false, discard };
}

/**
 * Merged into the default branch (the project folder's branch, or origin/<it>), or its upstream is gone (a merged PR
 * branch deleted on the remote); a missing branch counts as merged (nothing to lose). Unknown → undefined.
 */
async function mergeState(
  deps: DeletePlanDeps,
  repo: string,
  branch: string,
): Promise<{ merged?: boolean; aheadBy?: number }> {
  if (!(await deps.git.localBranchExists(repo, branch))) return { merged: true, aheadBy: 0 };
  let into: string | undefined;
  try {
    into = await deps.worktrees.defaultBranch(repo);
  } catch {
    into = await deps.git.defaultBranch(repo);
  }
  const aheadBy = into ? await deps.git.aheadBy(repo, branch, into) : undefined;
  const facts = aheadBy !== undefined ? { aheadBy } : {};
  if (aheadBy === 0) return { merged: true, ...facts };
  if (into && !into.startsWith("origin/") && (await deps.git.remoteBranchExists(repo, `origin/${into}`))) {
    if (await deps.git.isAncestor(repo, `refs/heads/${branch}`, `refs/remotes/origin/${into}`)) {
      return { merged: true, ...facts };
    }
  }
  if (await deps.git.upstreamGone(repo, branch)) return { merged: true, ...facts };
  return into ? { merged: false, ...facts } : facts;
}

/**
 * true when `path` is missing (nothing to remove but its registration) or is a linked worktree of `repo` with
 * `branch` checked out (or detached when the thread has none). Unknown (git fails) → false.
 */
async function sameCheckout(
  wm: Pick<WorktreeManager, "list">,
  repo: string,
  path: string,
  branch: string | undefined,
): Promise<boolean> {
  if (!existsSync(path)) return true;
  try {
    const list = await wm.list(repo);
    const at = list.findIndex((w) => sameDir(w.path, path));
    return at > 0 && (list[at]?.branch ?? undefined) === branch;
  } catch {
    return false;
  }
}

function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  if (!folderGate().mayTouch(a) || !folderGate().mayTouch(b)) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Workspace thread delete: what happens to the lanes attributed to it (ADR 0003; never removed by default). */
export interface LaneDeleteChoices {
  removeLanes?: readonly string[];
  deleteLaneBranches?: readonly string[];
  discardChanges?: boolean;
  force?: boolean;
}

export async function planLaneDeletes(
  deps: DeletePlanDeps,
  lanes: readonly Lane[],
  choices: LaneDeleteChoices,
): Promise<{ lanes: DeleteLanePlan[]; blocked?: CcxError }> {
  const remove = new Set(choices.removeLanes ?? []);
  const dropBranch = new Set(choices.deleteLaneBranches ?? []);
  const discard = choices.discardChanges ?? choices.force === true;
  const known = new Set(lanes.map((l) => l.id));
  let blocked: CcxError | undefined;
  for (const id of [...remove, ...dropBranch]) {
    if (!known.has(id)) blocked ??= new CcxError("bad_request", `lane ${id} is not one of this thread's lanes`);
  }
  for (const id of dropBranch) {
    if (!remove.has(id)) blocked ??= new CcxError("bad_request", `lane ${id}: its branch goes only with its folder`);
  }
  const out: DeleteLanePlan[] = [];
  for (const lane of lanes) {
    const branch = lane.branch && lane.branch !== "HEAD" ? lane.branch : undefined;
    let dirtyFiles = 0;
    if (folderGate().mayTouch(lane.worktreePath) && existsSync(lane.worktreePath)) {
      dirtyFiles = await deps.git.dirtyCount(lane.worktreePath).catch(() => 0);
    }
    let aheadBy: number | undefined;
    let merged: boolean | undefined;
    let pushed: boolean | undefined;
    if (branch && folderGate().mayTouch(lane.repo)) {
      const into = lane.base ?? (await deps.git.defaultBranch(lane.repo));
      if (into && into !== branch) {
        aheadBy = await deps.git.aheadBy(lane.repo, branch, into);
        if (aheadBy !== undefined) merged = aheadBy === 0;
      }
      const up = await deps.git.upstreamOf(lane.repo, branch);
      pushed = up ? await deps.git.isAncestor(lane.repo, `refs/heads/${branch}`, `refs/remotes/${up}`) : false;
    }
    const wantRemove = remove.has(lane.id) && lane.worktreePath !== lane.repo;
    const wantBranch = wantRemove && branch !== undefined && dropBranch.has(lane.id);
    if (wantRemove && dirtyFiles > 0 && !discard) {
      blocked ??= new CcxError(
        "worktree_dirty",
        `lane ${lane.worktreePath} has ${plural(dirtyFiles, "uncommitted change")}: keep it, or discard them (discardChanges)`,
      );
    }
    const facts = {
      ...(aheadBy !== undefined ? { aheadBy } : {}),
      ...(merged !== undefined ? { merged } : {}),
      ...(pushed !== undefined ? { pushed } : {}),
    };
    out.push({
      laneId: lane.id,
      path: lane.worktreePath,
      repo: lane.repo,
      ...(branch ? { branch } : {}),
      action: wantRemove ? "remove" : "keep",
      branchAction: wantBranch ? "delete" : "keep",
      defaultChecked: false,
      dirtyFiles,
      ...facts,
      reasonText: wantRemove
        ? `The lane folder is removed${dirtyFiles > 0 ? ` with ${plural(dirtyFiles, "uncommitted change")}` : ""}${
            wantBranch
              ? `, and branch ${branch} is deleted${aheadBy ? ` (${plural(aheadBy, "commit")} not merged)` : ""}`
              : ""
          }.`
        : "The session (or a skill) made this lane, not ccx: it stays unless you choose to remove it.",
    });
  }
  return { lanes: out, ...(blocked ? { blocked } : {}) };
}
