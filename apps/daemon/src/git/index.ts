/**
 * WorktreeManager (src/interfaces.ts). OWNER: git work stream. Implemented in ./worktrees.ts.
 *
 * - Factory: `createWorktreeManager(opts?: { gitBin?: string }): WorktreeManager`.
 * - Shells out to `git -C <repo> ...` (argv arrays, GIT_DIR & co. stripped, GIT_TERMINAL_PROMPT=0);
 *   never changes the main checkout's HEAD. Repo and worktree paths must be absolute.
 * - Errors map to CcxError: conflict (path/branch exists, branch checked out elsewhere, dirty worktree
 *   without force), not_found (missing repo/branch/ref/worktree), bad_request (not a repo, invalid
 *   branch name, removing the main worktree), branch_unmerged (deleteBranch without force).
 * - isMerged = `git merge-base --is-ancestor refs/heads/<branch> <into>` (into defaults to defaultBranch,
 *   the branch checked out in the main worktree). deleteBranch without force refuses unmerged branches.
 * - deleteBranchIfMerged() is the SPEC §4.1 delete flow: returns { status: "needs_confirmation" } for an
 *   unmerged branch instead of deleting it.
 * - Default worktree location: `<repo>/../.ccx-worktrees/<repo-name>/<slug>` (defaultWorktreePath;
 *   pass a root to relocate to `<root>/<repo-name>/<slug>`). slugify() makes the slug from a title.
 * - Tests create throwaway repos under a temp dir (test/setup.ts provides HOME and git identity).
 */

export type { WorktreeInfo, WorktreeManager } from "../interfaces";
export {
  type BranchGit,
  createBranchGit,
  FETCH_TIMEOUT_MS,
  fuzzyScore,
  type GitBranch,
  suggestBranchName,
  type WorktreeHead,
} from "./branches";
export {
  type BranchCleanup,
  type CreateWorktreeManagerOptions,
  createWorktreeManager,
  defaultWorktreePath,
  deleteBranchIfMerged,
  folderNameForBranch,
  isFolderName,
  slugify,
} from "./worktrees";
