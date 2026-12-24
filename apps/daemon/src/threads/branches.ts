/**
 * Branches of repo-project threads (docs/api-changes-2026-12.md "Branches"):
 *
 * - planWorktree: which branch a new worktree gets (a new one, an existing local one, or a local branch tracking a
 *   remote one), whether ccx owns it, and the folder (named after the branch, numbered when taken). Owned = ccx
 *   created the branch; an existing branch the user chose is never owned. Ownership is a persisted record (store
 *   migration 13: owned branch name + creation commit), never inferred from a name or a folder.
 * - listBranches: GET /v1/projects/:id/branches.
 * - branchChange: what a thread's worktree HEAD now says (renames, switches, detached HEAD) means for Thread.branch and
 *   the ownership record. A rename of the owned branch keeps ownership: the old ref is gone and the reflog of the new
 *   one records the rename (or, with reflogs off, its tip descends from the creation commit).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BranchInfo, ListBranchesResponse, Thread } from "@ccx/protocol";
import { BRANCH_LIMIT_DEFAULT, BRANCH_LIMIT_MAX } from "@ccx/protocol";
import { CcxError } from "../errors";
import { type BranchGit, fuzzyScore, type GitBranch, suggestBranchName } from "../git/branches";
import { defaultWorktreePath, folderNameForBranch, slugify } from "../git/worktrees";
import type { BranchRecord, ThreadPatch, WorktreeInfo, WorktreeManager } from "../interfaces";

export interface WorktreeRequest {
  branch?: string;
  baseRef?: string;
  useExistingBranch?: boolean;
  fetch?: boolean;
}

/** How a thread's new worktree is made (`worktrees.add` arguments) and what ccx owns of it. */
export interface WorktreePlan {
  branch: string;
  path: string;
  createBranch: boolean;
  baseRef?: string;
  track?: boolean;
  /** ccx creates the branch (deleting the thread may delete it); false for a branch the user chose. */
  ownsBranch: boolean;
}

export interface BranchPlanDeps {
  git: BranchGit;
  worktrees: Pick<WorktreeManager, "list">;
  /** Config.worktreeRoot. */
  root?: string;
  /** Config.branchPrefix (default none). */
  prefix?: string;
  /** Folders other threads already use (never reused for a new worktree). */
  takenPaths?: ReadonlySet<string>;
}

/** Plans (and, with `fetch`, fetches for) a new worktree of `repo`. Changes no checkout. */
export async function planWorktree(
  deps: BranchPlanDeps,
  repo: string,
  title: string,
  req: WorktreeRequest,
): Promise<WorktreePlan> {
  const { git } = deps;
  const remotes = await git.remotes(repo);
  const splitRemote = (ref: string): { remote: string; branch: string } | undefined => {
    const remote = remotes.find((r) => ref.startsWith(`${r}/`) && ref.length > r.length + 1);
    return remote ? { remote, branch: ref.slice(remote.length + 1) } : undefined;
  };
  const checkName = async (name: string) => {
    if (!(await git.validBranchName(repo, name))) throw new CcxError("bad_request", `invalid branch name "${name}"`);
  };

  if (req.useExistingBranch) {
    if (req.baseRef !== undefined) throw new CcxError("bad_request", "baseRef cannot be used with useExistingBranch");
    const name = req.branch?.trim();
    if (!name) throw new CcxError("bad_request", "useExistingBranch needs the branch to check out");
    await checkName(name);
    const named = splitRemote(name);
    if (req.fetch) {
      if (named) await git.fetch(repo, named.remote, named.branch);
      else if (!(await git.localBranchExists(repo, name)) && remotes.includes("origin")) {
        await git.fetch(repo, "origin", name).catch((err: unknown) => {
          if (!(err instanceof CcxError && err.code === "not_found")) throw err;
        });
      }
    }
    if (await git.localBranchExists(repo, name)) {
      return { branch: name, createBranch: false, ownsBranch: false, path: await freePath(deps, repo, name) };
    }
    let remoteRef: { remote: string; branch: string } | undefined;
    if (named && (await git.remoteBranchExists(repo, name))) remoteRef = named;
    else {
      const found: string[] = [];
      for (const r of remotes) if (await git.remoteBranchExists(repo, `${r}/${name}`)) found.push(r);
      if (found.length > 1) {
        throw new CcxError("conflict", `branch ${name} exists on several remotes (${found.join(", ")}): choose one`);
      }
      if (found[0]) remoteRef = { remote: found[0], branch: name };
    }
    if (!remoteRef) throw new CcxError("not_found", `branch ${name} not found (neither local nor remote)`);
    const local = remoteRef.branch;
    await checkName(local);
    if (await git.localBranchExists(repo, local)) {
      throw new CcxError(
        "conflict",
        `a local branch ${local} already exists: choose it instead of ${remoteRef.remote}/${local}`,
      );
    }
    return {
      branch: local,
      createBranch: true,
      baseRef: `${remoteRef.remote}/${remoteRef.branch}`,
      track: true,
      ownsBranch: false,
      path: await freePath(deps, repo, local),
    };
  }

  let base = req.baseRef;
  if (req.fetch) {
    if (base === undefined) {
      if (!remotes.includes("origin"))
        throw new CcxError("conflict", "fetch needs a remote named origin (or a baseRef)");
      const def = (await git.defaultBranch(repo)) ?? "main";
      base = def.startsWith("origin/") ? def : `origin/${def}`;
    }
    const named = splitRemote(base);
    if (named) await git.fetch(repo, named.remote, named.branch);
    else if (remotes.includes("origin") && (await git.localBranchExists(repo, base))) {
      // A local base with unpushed commits stays the base; its origin counterpart is refreshed when it exists.
      const fetched = await git.fetch(repo, "origin", base).then(
        () => true,
        (err: unknown) => {
          if (!(err instanceof CcxError && err.code === "not_found")) throw err;
          return false;
        },
      );
      // Only behind origin: start from origin, which holds every local commit too.
      const local = `refs/heads/${base}`;
      const remote = `refs/remotes/origin/${base}`;
      if (
        fetched &&
        (await git.commitOf(repo, local)) !== (await git.commitOf(repo, remote)) &&
        (await git.isAncestor(repo, local, remote))
      ) {
        base = `origin/${base}`;
      }
    }
  }
  let branch = req.branch?.trim();
  if (branch) await checkName(branch);
  else {
    const taken = new Set<string>();
    for (const b of await git.listBranches(repo)) taken.add(b.isRemote ? (b.remoteBranch ?? b.name) : b.name);
    branch = suggestBranchName(slugify(title, 40), deps.prefix ?? "", taken);
    await checkName(branch);
  }
  if (await git.localBranchExists(repo, branch)) {
    throw new CcxError("conflict", `branch ${branch} already exists (choose it as an existing branch instead)`);
  }
  return {
    branch,
    createBranch: true,
    ...(base !== undefined ? { baseRef: base } : {}),
    ownsBranch: true,
    path: await freePath(deps, repo, branch),
  };
}

/** `<root>/<repo>/<branch as a folder name>`, numbered (`-2`, `-3`) past folders on disk, in git or of threads. */
async function freePath(deps: BranchPlanDeps, repo: string, branch: string): Promise<string> {
  const registered = new Set((await deps.worktrees.list(repo)).map((w) => w.path));
  const name = folderNameForBranch(branch);
  for (let i = 1; ; i++) {
    const path = defaultWorktreePath(repo, i === 1 ? name : `${name}-${i}`, deps.root);
    if (!existsSync(path) && !registered.has(path) && !deps.takenPaths?.has(path)) return path;
  }
}

/** GET /v1/projects/:id/branches. */
export async function listBranches(
  deps: { git: BranchGit; worktrees: Pick<WorktreeManager, "list">; prefix?: string },
  project: { id: string; repoPath: string },
  threads: readonly Thread[],
  query: { q?: string; title?: string; limit?: number },
): Promise<ListBranchesResponse> {
  const { git } = deps;
  const repo = project.repoPath;
  const [all, worktrees, defaultBranch] = await Promise.all([
    git.listBranches(repo),
    deps.worktrees.list(repo),
    git.defaultBranch(repo),
  ]);
  const localNames = new Set(all.filter((b) => !b.isRemote).map((b) => b.name));
  const at = new Map<string, WorktreeInfo>();
  for (const w of worktrees) if (w.branch) at.set(w.branch, w);
  const info = (b: GitBranch): BranchInfo => {
    if (b.isRemote) {
      return {
        name: b.name,
        isRemote: true,
        ...(b.remote ? { remote: b.remote } : {}),
        ...(b.remoteBranch ? { localName: b.remoteBranch, hasLocal: localNames.has(b.remoteBranch) } : {}),
        commit: b.commit,
        ...(b.lastCommitAt !== undefined ? { lastCommitAt: b.lastCommitAt } : {}),
        ...(b.subject ? { subject: b.subject } : {}),
      };
    }
    const wt = at.get(b.name);
    const thread = wt ? threads.find((t) => !t.unmanaged && t.worktreePath === wt.path) : undefined;
    return {
      name: b.name,
      isRemote: false,
      ...(b.upstream ? { upstream: b.upstream } : {}),
      ...(wt ? { checkedOutAt: wt.path } : {}),
      ...(thread ? { threadId: thread.id } : {}),
      // A linked worktree no thread of ccx made: offer "Open thread in <folder>".
      ...(wt && wt !== worktrees[0] && !threads.some((t) => t.worktreePath === wt.path && t.ownsWorktree)
        ? { external: true }
        : {}),
      commit: b.commit,
      ...(b.lastCommitAt !== undefined ? { lastCommitAt: b.lastCommitAt } : {}),
      ...(b.subject ? { subject: b.subject } : {}),
    };
  };
  const q = query.q?.trim() ?? "";
  const scored = all.flatMap((b) => {
    const score = q ? fuzzyScore(b.name, q) : 0;
    return score === undefined ? [] : [{ b, score }];
  });
  scored.sort(
    (x, y) =>
      y.score - x.score ||
      Number(x.b.isRemote) - Number(y.b.isRemote) ||
      (y.b.lastCommitAt ?? 0) - (x.b.lastCommitAt ?? 0) ||
      x.b.name.localeCompare(y.b.name),
  );
  const limit = Math.min(Math.max(1, query.limit ?? BRANCH_LIMIT_DEFAULT), BRANCH_LIMIT_MAX);
  const main = worktrees[0];
  const title = query.title?.trim();
  let suggested: string | undefined;
  if (title) {
    const taken = new Set(all.map((b) => (b.isRemote ? (b.remoteBranch ?? b.name) : b.name)));
    suggested = suggestBranchName(slugify(title, 40), deps.prefix ?? "", taken);
  }
  return {
    projectId: project.id,
    branches: scored.slice(0, limit).map((s) => info(s.b)),
    truncated: scored.length > limit,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(main ? { currentHead: main.branch ?? main.head } : {}),
    ...(suggested ? { suggested } : {}),
  };
}

/**
 * What the HEAD now checked out in a thread's worktree (`current`, null = detached) means for the thread: the new
 * Thread.branch and, when the owned branch was renamed there, the record's new name. undefined: nothing changed.
 */
export async function branchChange(
  git: BranchGit,
  repo: string,
  thread: Pick<Thread, "branch">,
  record: BranchRecord | undefined,
  current: string | null,
): Promise<ThreadPatch | undefined> {
  const before = thread.branch || null;
  if (current === before) return undefined;
  const patch: ThreadPatch = { branch: current ?? "" };
  if (record && current !== null && current !== record.branch) {
    // A rename (git branch -m) of the owned branch inside this worktree: the old name is gone and the new branch
    // came from it. Switching to another branch that already existed is not a rename.
    if (!(await git.localBranchExists(repo, record.branch))) {
      const renamed = await git.renamedFrom(repo, record.branch, current);
      const owned =
        renamed ??
        (record.origin !== undefined && (await git.isAncestor(repo, record.origin, `refs/heads/${current}`)));
      if (owned) patch.ownedBranch = current;
    }
  }
  return patch;
}

/** The worktree folder of `path` lives next to it: `<parent>/<name>`. */
export function siblingPath(path: string, name: string): string {
  return join(path, "..", name);
}
