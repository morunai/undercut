/**
 * WorktreeManager over the git CLI (SPEC §4.1). argv arrays only; every repo-relative call is
 * `git -C <repo> ...`, so the main checkout's HEAD is never changed.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import type { WorktreeInfo, WorktreeManager } from "../interfaces";
import { type ExecResult, exec } from "../tmux/exec";

export interface CreateWorktreeManagerOptions {
  gitBin?: string;
}

/** Result of {@link deleteBranchIfMerged}: unmerged branches are never deleted without confirmation. */
export type BranchCleanup =
  | { status: "deleted"; branch: string }
  | { status: "missing"; branch: string }
  | { status: "needs_confirmation"; branch: string; into: string; reason: "unmerged" };

export function createWorktreeManager(opts: CreateWorktreeManagerOptions = {}): WorktreeManager {
  return new CliWorktreeManager(opts.gitBin ?? "git");
}

/** Env vars that would redirect git away from `-C <repo>` (e.g. when the daemon runs from a git hook). */
const GIT_REDIRECT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];

class CliWorktreeManager implements WorktreeManager {
  constructor(private readonly gitBin: string) {}

  async isRepo(path: string): Promise<boolean> {
    await folderGate().require(path);
    if (!existsSync(path)) return false;
    const r = await this.git(path, ["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.trim() === "true";
  }

  async topLevel(path: string): Promise<string | undefined> {
    if (!isAbsolute(path)) return undefined;
    await folderGate().require(path);
    if (!existsSync(path)) return undefined;
    const r = await this.git(path, ["rev-parse", "--show-toplevel"]);
    const top = r.stdout.trim();
    if (r.code !== 0 || !top) return undefined;
    if (!folderGate().mayTouch(top)) return top;
    try {
      return realpathSync(top);
    } catch {
      return undefined;
    }
  }

  async defaultBranch(repo: string): Promise<string> {
    const main = (await this.list(repo))[0];
    if (main?.branch) return main.branch;
    // Main checkout is detached: fall back to origin/HEAD, then main/master.
    const origin = await this.git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    if (origin.code === 0 && origin.stdout.trim().startsWith("origin/")) {
      const name = origin.stdout.trim().slice("origin/".length);
      if (await this.branchExists(repo, name)) return name;
    }
    for (const name of ["main", "master"]) if (await this.branchExists(repo, name)) return name;
    throw new CcxError("not_found", `cannot determine the default branch of ${repo}`);
  }

  async add(
    repo: string,
    branch: string,
    path: string,
    opts: { baseRef?: string; createBranch?: boolean; track?: boolean } = {},
  ): Promise<void> {
    await this.requireRepo(repo);
    await this.checkBranchName(repo, branch);
    const target = absolutePath(path);
    await folderGate().require(target);
    if (existsSync(target)) throw new CcxError("conflict", `worktree path ${target} already exists`);
    const exists = await this.branchExists(repo, branch);
    let args: string[];
    if (opts.createBranch ?? true) {
      if (exists) {
        throw new CcxError("conflict", `branch ${branch} already exists (choose it as an existing branch instead)`);
      }
      const base = opts.baseRef ?? "HEAD";
      if (base.startsWith("-")) throw new CcxError("bad_request", `invalid base ref "${base}"`);
      const verify = await this.git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
      if (verify.code !== 0) {
        const born = await this.git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
        if (born.code !== 0) {
          throw new CcxError(
            "conflict",
            "This repository has no commit yet. Make a first commit, then a thread can have its own worktree.",
          );
        }
        throw new CcxError("not_found", `base ref ${base} not found`);
      }
      // --track: a local branch that follows the remote-tracking branch `base` (its upstream).
      args = opts.track
        ? ["worktree", "add", "--track", "-b", branch, "--", target, `refs/remotes/${base}`]
        : ["worktree", "add", "-b", branch, "--", target, verify.stdout.trim()];
    } else {
      if (!exists) throw new CcxError("not_found", `branch ${branch} not found`);
      const at = (await this.list(repo)).find((w) => w.branch === branch);
      if (at) throw new CcxError("conflict", `branch ${branch} is already checked out in ${at.path}`);
      args = ["worktree", "add", "--", target, branch];
    }
    const r = await this.git(repo, args);
    if (r.code !== 0) {
      // A failing post-checkout hook still leaves a complete worktree: git runs the hook after the checkout.
      // Checked first, as the hook's own output may say "already exists".
      const made = (await this.list(repo)).some((w) => w.branch === branch && samePath(w.path, target));
      if (made) return;
      const msg = r.stderr.trim();
      if (/already (checked out|used by worktree)|already exists/i.test(msg)) throw new CcxError("conflict", msg);
      throw gitError("worktree add", r);
    }
  }

  /** `submodules`: git removes a folder with submodules only by force; the caller knows that no commit is lost. */
  async remove(repo: string, path: string, opts: { force?: boolean; submodules?: boolean } = {}): Promise<void> {
    await this.requireRepo(repo);
    const target = absolutePath(path);
    const known = (await this.list(repo)).findIndex((w) => samePath(w.path, target));
    if (known === 0) throw new CcxError("bad_request", `refusing to remove the main worktree ${target}`);
    if (known < 0) throw new CcxError("not_found", `${target} is not a worktree of ${repo}`);
    await folderGate().require(target);
    if (existsSync(target)) {
      let r = await this.git(repo, ["worktree", "remove", ...(opts.force ? ["--force"] : []), "--", target]);
      if (r.code !== 0 && opts.submodules && /containing submodules/i.test(r.stderr)) {
        const args = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"];
        const status = await this.git(target, args);
        if (status.code !== 0 || status.stdout.trim() !== "") {
          throw new CcxError("conflict", `${target} has changes in a submodule`);
        }
        r = await this.git(repo, ["worktree", "remove", "--force", "--", target]);
      }
      if (r.code !== 0) {
        const msg = r.stderr.trim();
        if (/modified or untracked|use --force|locked|containing submodules/i.test(msg))
          throw new CcxError("conflict", msg);
        throw gitError("worktree remove", r);
      }
    }
    // Also drops the registration when the directory was already deleted by hand.
    const prune = await this.git(repo, ["worktree", "prune"]);
    if (prune.code !== 0) throw gitError("worktree prune", prune);
  }

  async list(repo: string): Promise<WorktreeInfo[]> {
    await this.requireCheckout(repo);
    const r = await this.git(repo, ["worktree", "list", "--porcelain", "-z"]);
    if (r.code !== 0) throw notRepository(repo, r) ?? gitError("worktree list", r);
    const out: WorktreeInfo[] = [];
    let cur: WorktreeInfo | undefined;
    for (const field of r.stdout.split("\0")) {
      if (field === "") {
        if (cur) out.push(cur);
        cur = undefined;
      } else if (field.startsWith("worktree ")) {
        cur = { path: field.slice("worktree ".length), head: "" };
      } else if (cur && field.startsWith("HEAD ")) {
        cur.head = field.slice("HEAD ".length);
      } else if (cur && field.startsWith("branch ")) {
        cur.branch = field.slice("branch ".length).replace(/^refs\/heads\//, "");
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  async isMerged(repo: string, branch: string, into?: string): Promise<boolean> {
    await this.requireRepo(repo);
    if (!(await this.branchExists(repo, branch))) throw new CcxError("not_found", `branch ${branch} not found`);
    const target = into ?? (await this.defaultBranch(repo));
    const intoRef = await this.git(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${target}^{commit}`,
    ]);
    if (intoRef.code !== 0) throw new CcxError("not_found", `ref ${target} not found`);
    const r = await this.git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, intoRef.stdout.trim()]);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw gitError("merge-base", r);
  }

  async deleteBranch(repo: string, branch: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.requireRepo(repo);
    if (!(await this.branchExists(repo, branch))) throw new CcxError("not_found", `branch ${branch} not found`);
    // Merged-ness is judged against the default branch (not git's "merged into HEAD/upstream" rule),
    // so the check is ours and the deletion itself uses -D.
    if (!opts.force && !(await this.isMerged(repo, branch))) {
      throw new CcxError("branch_unmerged", `branch ${branch} is not merged into ${await this.defaultBranch(repo)}`);
    }
    const r = await this.git(repo, ["branch", "-D", "--", branch]);
    if (r.code !== 0) {
      const msg = r.stderr.trim();
      if (/checked out|used by worktree/i.test(msg)) throw new CcxError("conflict", msg);
      throw gitError("branch -D", r);
    }
  }

  async move(repo: string, from: string, to: string): Promise<void> {
    await this.requireRepo(repo);
    const source = absolutePath(from);
    const target = absolutePath(to);
    const known = (await this.list(repo)).findIndex((w) => samePath(w.path, source));
    if (known === 0) throw new CcxError("bad_request", `refusing to move the main worktree ${source}`);
    if (known < 0) throw new CcxError("not_found", `${source} is not a worktree of ${repo}`);
    await folderGate().require(source);
    await folderGate().require(target);
    if (existsSync(target)) throw new CcxError("conflict", `a folder ${target} already exists`);
    const r = await this.git(repo, ["worktree", "move", "--", source, target]);
    if (r.code !== 0) {
      const msg = r.stderr.trim();
      if (/locked|submodule|already exists|not a working tree/i.test(msg)) throw new CcxError("conflict", msg);
      throw gitError("worktree move", r);
    }
  }

  async isDirty(path: string): Promise<boolean> {
    await this.requireCheckout(path);
    const r = await this.git(path, ["status", "--porcelain", "--untracked-files=normal"]);
    if (r.code !== 0) throw notRepository(path, r) ?? gitError("status", r);
    return r.stdout.trim() !== "";
  }

  private async branchExists(repo: string, branch: string): Promise<boolean> {
    return (await this.git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  }

  private async checkBranchName(repo: string, branch: string): Promise<void> {
    const r = await this.git(repo, ["check-ref-format", "--branch", branch]);
    if (branch.startsWith("-") || r.code !== 0 || r.stdout.trim() !== branch) {
      throw new CcxError("bad_request", `invalid branch name "${branch}"`);
    }
  }

  private async requireRepo(repo: string): Promise<void> {
    if (!isAbsolute(repo)) throw new CcxError("bad_request", `repository path must be absolute: ${repo}`);
    await folderGate().require(repo);
    if (!existsSync(repo)) throw new CcxError("not_found", `repository ${repo} not found`);
    if (!(await this.isRepo(repo))) throw new CcxError("bad_request", `${repo} is not a git repository`);
  }

  /** requireRepo for commands that only read: with a `.git` in it, the command itself says when it is not one. */
  private async requireCheckout(path: string): Promise<void> {
    if (isAbsolute(path)) await folderGate().require(path);
    if (!isAbsolute(path) || !existsSync(join(path, ".git"))) await this.requireRepo(path);
  }

  /** git in `repo`; never started in a macOS privacy folder that is not known to be accessible (CcxError 503). */
  private async git(repo: string, args: readonly string[]): Promise<ExecResult> {
    return runGit(this.gitBin, repo, args);
  }
}

/**
 * `git -C <repo> <args>` with GIT_DIR & co. stripped, no terminal prompts and the C locale; waits for folder access
 * first (CcxError 503 when a macOS privacy folder is not accessible). Network calls (fetch) never ask for
 * credentials or an ssh passphrase: they fail instead.
 */
export async function runGit(
  gitBin: string,
  repo: string,
  args: readonly string[],
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<ExecResult> {
  await folderGate().require(repo);
  const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const key of GIT_REDIRECT_VARS) delete env[key];
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  return exec([gitBin, "-C", repo, ...args], {
    env,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
}

/**
 * Deletes `branch` only when it is merged into the default branch (SPEC §4.1 "delete branch only if
 * merged (confirm otherwise)"). Otherwise returns needs_confirmation and changes nothing; the caller
 * asks the user, then calls `wm.deleteBranch(repo, branch, { force: true })`.
 */
export async function deleteBranchIfMerged(wm: WorktreeManager, repo: string, branch: string): Promise<BranchCleanup> {
  let merged: boolean;
  try {
    merged = await wm.isMerged(repo, branch);
  } catch (err) {
    if (err instanceof CcxError && err.code === "not_found" && err.message.startsWith(`branch ${branch} `)) {
      return { status: "missing", branch };
    }
    throw err;
  }
  if (!merged) return { status: "needs_confirmation", branch, into: await wm.defaultBranch(repo), reason: "unmerged" };
  await wm.deleteBranch(repo, branch);
  return { status: "deleted", branch };
}

/**
 * Default worktree location: `<repo>/../.ccx-worktrees/<repo-name>/<slug>`, i.e. a hidden sibling of
 * the repository, so worktrees never appear inside the repo (no .gitignore churn, no nested
 * checkouts picked up by tooling). Pass `root` (Config.worktreeRoot, from CCX_WORKTREE_ROOT) to use
 * `<root>/<repo-name>/<slug>` instead.
 */
export function defaultWorktreePath(repo: string, slug: string, root?: string): string {
  if (!isFolderName(slug)) throw new CcxError("bad_request", `invalid worktree slug "${slug}"`);
  const repoPath = resolve(repo);
  const base = root ? resolve(root) : join(dirname(repoPath), ".ccx-worktrees");
  return join(base, basename(repoPath), slug);
}

/** A worktree folder name ccx makes or accepts: lowercase ASCII letters, digits, `.`, `_`, `-`; no `..`. */
export function isFolderName(name: string): boolean {
  return name.length <= 100 && /^[a-z0-9][a-z0-9._-]*$/.test(name) && !name.includes("..");
}

/**
 * Worktree folder name for a branch ("feature/Login-Fix" -> "feature-login-fix"): slashes and anything else outside
 * `[a-z0-9._-]` become `-`, lowercased; "worktree" if nothing is left.
 */
export function folderNameForBranch(branch: string): string {
  const name = branch
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .slice(0, 80)
    .replace(/^[-._]+|[-.]+$/g, "");
  return name && isFolderName(name) ? name : "worktree";
}

/** Lowercase ASCII slug for paths/branches ("Fix the cart!" -> "fix-the-cart"); "thread" if empty. */
export function slugify(title: string, maxLength = 40): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, "");
  return slug || "thread";
}

function absolutePath(path: string): string {
  if (!isAbsolute(path)) throw new CcxError("bad_request", `worktree path must be absolute: ${path}`);
  return resolve(path);
}

/** git prints realpaths (e.g. /private/var on macOS); compare canonical spellings. */
function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  if (!folderGate().mayTouch(a) || !folderGate().mayTouch(b)) return false;
  return canonical(a) === canonical(b);
}

/** realpath, tolerating a missing leaf (a worktree directory deleted by hand). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/** Newer git says a pruned worktree's `.git` file "does not point to a valid repository". */
function notRepository(path: string, r: ExecResult): CcxError | undefined {
  if (!/not a git repository|must be run in a work tree|does not point to a valid repository/i.test(r.stderr))
    return undefined;
  return new CcxError("bad_request", `${path} is not a git repository`);
}

function gitError(op: string, r: ExecResult): CcxError {
  return new CcxError("internal", `git ${op} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}
