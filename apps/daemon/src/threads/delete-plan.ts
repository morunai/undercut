/**
 * What deleting a thread does to its worktree folder and branch (docs/api-changes-2026-12.md "Branches" → "Delete").
 *
 * The client shows one confirmation with two checkboxes ("Remove the folder", "Delete the branch"); the daemon takes
 * the explicit choices and fills the absent ones with defaults:
 *   removeWorktree = owned && clean && not shared && still the checkout ccx made
 *   deleteBranch   = owned && merged && the worktree is removed
 * merged needs proof: the default branch (local, or origin/<it>) contains the branch tip. A gone upstream (`[gone]`)
 * proves nothing (a PR branch deleted on the remote may still carry local commits nobody merged).
 * Rules: a folder / branch ccx did not create is never removed / deleted (asking for it is 400); removing a dirty
 * worktree needs discardChanges (409 `worktree_dirty`); deleting an unmerged owned branch needs the tip the user saw
 * (`branchTip`, else 409 `branch_unmerged`), and merged-ness is checked again right before the branch is deleted.
 * `force` (legacy) = all three true, applied to what ccx owns only. Reads git; changes nothing.
 */
import { existsSync, realpathSync } from "node:fs";
import type { DeleteBranchPlan, DeleteLanePlan, DeleteWorktreePlan, Lane, Project, Thread } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import { type BranchGit, isBuildOutput } from "../git/branches";
import type { WorktreeManager } from "../interfaces";

export interface DeleteChoices {
  removeLanes?: readonly string[];
  deleteLaneBranches?: readonly string[];
  removeWorktree?: boolean;
  deleteBranch?: boolean;
  discardChanges?: boolean;
  /** The branch tip the user confirmed (DeleteBranchPlan.commit): needed to delete a branch that is not merged. */
  branchTip?: string;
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
/** Longest ignoredFiles / buildOutput list in a plan. */
const LIST_MAX = 100;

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
  // A session outside ccx counts only while a claude runs it (openElsewhere); an old transcript uses nothing.
  const sharers = others.filter((t) => t.worktreePath === path && (!t.unmanaged || t.openElsewhere !== undefined));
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
  // Ignored files Git cannot restore (.env.local, local data): a clean checkout may still hold unique work.
  const ignored = existsSync(path) ? await deps.git.ignoredEntries(path) : [];
  const unique = ignored.filter((e) => !isBuildOutput(e));
  const buildOutput = ignored.filter((e) => isBuildOutput(e));
  const ignoredFacts = {
    ...(unique.length > 0 ? { ignoredFiles: unique.slice(0, LIST_MAX), ignoredCount: unique.length } : {}),
    ...(buildOutput.length > 0 ? { buildOutput: buildOutput.slice(0, LIST_MAX) } : {}),
  };
  const looseCommits = existsSync(path) ? await deps.git.looseCommits(path) : 0;
  const loose = looseCommits > 0 ? { looseCommits } : {};
  const defaultRemove = dirtyFiles === 0 && unique.length === 0 && looseCommits === 0;
  const remove = wantRemove ?? defaultRemove;
  const named = (list: readonly string[]) =>
    `${list.slice(0, 3).join(", ")}${list.length > 3 ? `, and ${list.length - 3} more` : ""}`;
  const ignoredText =
    unique.length > 0 ? `${plural(unique.length, "ignored file")} Git cannot restore (${named(unique)})` : "";

  // The branch: only the owned one (Thread.ownsBranch: the ccx branch is the one checked out) can go.
  let merged: boolean | undefined;
  let aheadBy: number | undefined;
  let commit: string | undefined;
  if (ownsBranch && branchName) ({ merged, aheadBy, commit } = await mergeState(deps, project.repoPath, branchName));
  const branchFacts = {
    ...(merged !== undefined ? { merged } : {}),
    ...(aheadBy !== undefined ? { aheadBy } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
  const defaultDelete = ownsBranch && merged === true && defaultRemove && branchSharers.length === 0;
  const del = ownsBranch && branchSharers.length === 0 && (wantDelete ?? (merged === true && remove));

  const lost = [
    dirtyFiles > 0 ? plural(dirtyFiles, "uncommitted change") : "",
    looseCommits > 0 ? `${plural(looseCommits, "commit")} on no branch` : "",
    ignoredText,
  ].filter(Boolean);
  const kept = dirtyFiles > 0 ? "dirty" : looseCommits > 0 ? "unmerged" : "ignored_files";
  const worktree: DeleteWorktreePlan = remove
    ? {
        path,
        action: "remove",
        owned: true,
        defaultChecked: defaultRemove,
        dirtyFiles,
        ...loose,
        ...ignoredFacts,
        reasonText:
          lost.length > 0
            ? `The folder is removed and its ${lost.join(" and its ")} discarded.`
            : "ccx created this folder for the thread; it is removed (nothing uncommitted).",
      }
    : {
        path,
        action: "keep",
        reason: wantRemove === false ? "kept" : kept,
        owned: true,
        defaultChecked: defaultRemove,
        dirtyFiles,
        ...loose,
        ...ignoredFacts,
        reasonText:
          wantRemove === false
            ? "The folder stays (you chose to keep it)."
            : `The folder stays: it has ${lost.join(" and ")}.`,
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
  if (remove && lost.length > 0 && !discard) {
    return refuse(
      new CcxError(
        "worktree_dirty",
        `${path} has ${lost.join(" and ")}: keep the folder, or discard them (discardChanges)`,
      ),
      {
        worktree: { ...worktree, action: "keep", reason: kept },
        ...withBranch(
          branch && branch.action === "delete" ? { ...branch, action: "keep", reason: "worktree_kept" } : branch,
        ),
      },
    );
  }
  // An unmerged branch goes only when the user confirmed exactly these commits (the tip the preview showed).
  const confirmedTip = commit !== undefined && choices.branchTip === commit;
  if (!force && del && remove && branch?.action === "delete" && merged !== true && !confirmedTip) {
    const lost = aheadBy ? `${plural(aheadBy, "commit")} not merged` : "commits that could not be shown to be merged";
    return refuse(
      new CcxError(
        "branch_unmerged",
        choices.branchTip
          ? `branch ${branchName} changed since the preview (it has ${lost} now): check the delete again`
          : `branch ${branchName} has ${lost}: confirm deleting it anyway (branchTip from the preview), or keep it`,
      ),
      { worktree, branch: { ...branch, action: "keep", reason: "unmerged", defaultChecked: false } },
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

export interface MergeState {
  /** true only with proof (a base contains the tip); false: every base lacks commits of it; undefined: unknown. */
  merged?: boolean;
  /** Smallest count of commits not in a base (local default branch, origin/<it>). */
  aheadBy?: number;
  /** The branch tip. */
  commit?: string;
}

/**
 * Merged = the default branch (the project folder's branch) or origin/<it> contains the branch tip. Nothing else is
 * proof: an upstream that is gone (`[gone]`, a PR branch deleted on the remote) may still leave local commits nobody
 * merged. A missing branch counts as merged (nothing to lose). Unknown (no default branch, git fails) → undefined.
 */
export async function mergeState(deps: DeletePlanDeps, repo: string, branch: string): Promise<MergeState> {
  if (!(await deps.git.localBranchExists(repo, branch))) return { merged: true, aheadBy: 0 };
  const commit = await deps.git.commitOf(repo, `refs/heads/${branch}`);
  const tip = commit !== undefined ? { commit } : {};
  let into: string | undefined;
  try {
    into = await deps.worktrees.defaultBranch(repo);
  } catch {
    into = await deps.git.defaultBranch(repo).catch(() => undefined);
  }
  if (!into) return tip;
  const name = into.startsWith("origin/") ? into.slice("origin/".length) : into;
  const bases: string[] = [];
  if (!into.startsWith("origin/") && (await deps.git.localBranchExists(repo, name))) bases.push(`refs/heads/${name}`);
  if (await deps.git.remoteBranchExists(repo, `origin/${name}`)) bases.push(`refs/remotes/origin/${name}`);
  if (bases.length === 0) return tip;
  let aheadBy: number | undefined;
  let unknown = false;
  for (const base of bases) {
    const n = await deps.git.aheadBy(repo, branch, base);
    if (n === undefined) unknown = true;
    else aheadBy = aheadBy === undefined ? n : Math.min(aheadBy, n);
  }
  const facts = { ...tip, ...(aheadBy !== undefined ? { aheadBy } : {}) };
  if (aheadBy === 0) return { merged: true, ...facts };
  // Not contained in any base that answered; a base that could not be read leaves it unknown (kept either way).
  return unknown ? facts : { merged: false, ...facts };
}

/**
 * Right before a planned branch delete runs: still safe? Merged now, or exactly the tip the user confirmed
 * (`branchTip`), or the legacy force. Anything else (new commits since the plan, merged-ness lost) keeps the branch.
 */
export async function branchStillDeletable(
  deps: DeletePlanDeps,
  repo: string,
  planned: DeleteBranchPlan,
  choices: Pick<DeleteChoices, "branchTip" | "force">,
): Promise<boolean> {
  if (choices.force === true) return true;
  const now = await mergeState(deps, repo, planned.name);
  if (now.merged === true) return true;
  return choices.branchTip !== undefined && now.commit === choices.branchTip;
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
