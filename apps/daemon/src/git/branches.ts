/**
 * Branch queries over the git CLI (docs/api-changes-2026-12.md "Branches"): the branch list for the new-worktree
 * picker, the HEAD of a worktree (branch tracking), rename evidence from the reflog, fetch with a deadline,
 * ahead/dirty counts for the delete preview, and the names ccx suggests for new branches and worktree folders.
 * argv arrays only (runGit); nothing here changes a checkout.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import { runGit } from "./worktrees";

/** One local or remote-tracking branch (GET /v1/projects/:id/branches). */
export interface GitBranch {
  /** `main`, `feature/x` (local) or `origin/feature/x` (remote-tracking). */
  name: string;
  isRemote: boolean;
  /** Remote branches: the remote (`origin`) and the branch name there (`feature/x`). */
  remote?: string;
  remoteBranch?: string;
  /** Local branches: `origin/main` when it tracks one. */
  upstream?: string;
  commit: string;
  /** Committer date of the tip, epoch ms. */
  lastCommitAt?: number;
  subject?: string;
}

/** HEAD of a worktree: the branch checked out, or null when detached; undefined commit on an unborn branch. */
export interface WorktreeHead {
  branch: string | null;
  commit?: string;
}

/** `git fetch` deadline: a network call must not hold a thread create for long (offline → a clear error). */
export const FETCH_TIMEOUT_MS = 20_000;

export interface BranchGit {
  listBranches(repo: string): Promise<GitBranch[]>;
  /** The branch checked out at `path` (null: detached), plus its commit. */
  head(path: string): Promise<WorktreeHead>;
  /** origin/HEAD, else the first of main / master / develop that exists (local, then origin/). */
  defaultBranch(repo: string): Promise<string | undefined>;
  localBranchExists(repo: string, name: string): Promise<boolean>;
  remoteBranchExists(repo: string, name: string): Promise<boolean>;
  remotes(repo: string): Promise<string[]>;
  /** Full commit of `ref`, undefined when it does not resolve. */
  commitOf(repo: string, ref: string): Promise<string | undefined>;
  isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean>;
  /**
   * The local branch `to` came from renaming `from` (possibly through several renames: from → a → to), as recorded
   * by the reflog `Branch: renamed refs/heads/<a> to refs/heads/<b>`. undefined: `to` has no reflog (reflogs off).
   */
  renamedFrom(repo: string, from: string, to: string): Promise<boolean | undefined>;
  /** `git branch -m <from> <to>` (run in the worktree that has `from` checked out). */
  renameBranch(path: string, from: string, to: string): Promise<void>;
  /** `git fetch <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>` with FETCH_TIMEOUT_MS. */
  fetch(repo: string, remote: string, branch: string): Promise<void>;
  /** The local branch tracks an upstream that no longer exists (`[gone]`: e.g. a merged PR branch deleted on the remote). */
  upstreamGone(repo: string, branch: string): Promise<boolean>;
  /** The upstream of a local branch (`origin/x`), undefined when it has none. */
  upstreamOf(repo: string, branch: string): Promise<string | undefined>;
  /** Commits on `branch` not reachable from `into`. */
  aheadBy(repo: string, branch: string, into: string): Promise<number | undefined>;
  /** Uncommitted changes (tracked or untracked, not ignored) as `git status --porcelain` lines. */
  dirtyCount(path: string): Promise<number>;
  /**
   * Commits that go with the work tree at `path`: made on no branch (a detached HEAD), or in one of its submodules
   * and not pushed.
   */
  looseCommits(path: string): Promise<number>;
  /**
   * Git-ignored entries in the work tree (`git status --porcelain -z --ignored`): files, or folders ending in `/`
   * when everything in them is ignored. Relative to `path`.
   */
  ignoredEntries(path: string): Promise<string[]>;
  /** `git check-ref-format --branch`: a valid new branch name (not starting with "-"). */
  validBranchName(repo: string, name: string): Promise<boolean>;
}

export function createBranchGit(gitBin = "git"): BranchGit {
  const git = (repo: string, args: readonly string[], timeoutMs?: number) =>
    runGit(gitBin, repo, args, timeoutMs === undefined ? {} : { timeoutMs });
  const refExists = async (repo: string, ref: string) =>
    (await git(repo, ["show-ref", "--verify", "--quiet", ref])).code === 0;

  return {
    async listBranches(repo) {
      const fmt = [
        "%(refname)",
        "%(objectname)",
        "%(upstream:short)",
        "%(committerdate:unix)",
        "%(symref)",
        "%(subject)",
      ];
      const r = await git(repo, ["for-each-ref", `--format=${fmt.join("%00")}`, "refs/heads", "refs/remotes"]);
      if (r.code !== 0) throw new CcxError("internal", `git for-each-ref failed: ${r.stderr.trim()}`);
      const out: GitBranch[] = [];
      for (const line of r.stdout.split("\n")) {
        if (!line) continue;
        const [ref = "", commit = "", upstream = "", date = "", symref = "", subject = ""] = line.split("\0");
        if (symref) continue; // origin/HEAD
        const when = Number(date);
        const common = {
          commit,
          ...(Number.isFinite(when) && when > 0 ? { lastCommitAt: when * 1000 } : {}),
          ...(subject ? { subject } : {}),
        };
        if (ref.startsWith("refs/heads/")) {
          out.push({ name: ref.slice(11), isRemote: false, ...(upstream ? { upstream } : {}), ...common });
        } else if (ref.startsWith("refs/remotes/")) {
          const name = ref.slice(13);
          const slash = name.indexOf("/");
          if (slash <= 0) continue;
          out.push({
            name,
            isRemote: true,
            remote: name.slice(0, slash),
            remoteBranch: name.slice(slash + 1),
            ...common,
          });
        }
      }
      return out;
    },

    async head(path) {
      const sym = await git(path, ["symbolic-ref", "--quiet", "HEAD"]);
      const commit = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      const sha = commit.code === 0 ? commit.stdout.trim() : undefined;
      // Not --short: that says `heads/x` when a tag is named x too.
      const branch = sym.stdout.trim().replace(/^refs\/heads\//, "");
      if (sym.code === 0 && branch) return { branch, ...(sha ? { commit: sha } : {}) };
      if (sym.code === 1 && sha) return { branch: null, commit: sha };
      throw new CcxError("internal", `cannot read HEAD of ${path}: ${sym.stderr.trim() || commit.stderr.trim()}`);
    },

    async defaultBranch(repo) {
      const origin = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
      const fromOrigin = origin.code === 0 ? origin.stdout.trim() : "";
      if (fromOrigin.startsWith("origin/")) {
        const name = fromOrigin.slice(7);
        if (await refExists(repo, `refs/heads/${name}`)) return name;
        return fromOrigin;
      }
      for (const name of ["main", "master", "develop"]) {
        if (await refExists(repo, `refs/heads/${name}`)) return name;
      }
      for (const name of ["main", "master", "develop"]) {
        if (await refExists(repo, `refs/remotes/origin/${name}`)) return `origin/${name}`;
      }
      return undefined;
    },

    localBranchExists: (repo, name) => refExists(repo, `refs/heads/${name}`),
    remoteBranchExists: (repo, name) => refExists(repo, `refs/remotes/${name}`),

    async remotes(repo) {
      const r = await git(repo, ["remote"]);
      return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
    },

    async commitOf(repo, ref) {
      if (ref.startsWith("-")) return undefined;
      const r = await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
      return r.code === 0 ? r.stdout.trim() : undefined;
    },

    async isAncestor(repo, ancestor, descendant) {
      return (await git(repo, ["merge-base", "--is-ancestor", ancestor, descendant])).code === 0;
    },

    async renamedFrom(repo, from, to) {
      const r = await git(repo, ["reflog", "show", "--format=%gs", `refs/heads/${to}`, "--"]);
      if (r.code !== 0) return undefined;
      const lines = r.stdout.split("\n").filter(Boolean);
      if (lines.length === 0) return undefined;
      // Newest first: walk the renames back from `to`.
      let name = to;
      for (const line of lines) {
        const m = /^Branch: renamed refs\/heads\/(.+) to refs\/heads\/(.+)$/.exec(line);
        if (m && m[2] === name) {
          name = m[1] as string;
          if (name === from) return true;
        }
      }
      return false;
    },

    async renameBranch(path, from, to) {
      const r = await git(path, ["branch", "-m", "--", from, to]);
      if (r.code !== 0) {
        const msg = r.stderr.trim();
        if (/already exists/i.test(msg)) throw new CcxError("conflict", `branch ${to} already exists`);
        throw new CcxError("internal", `git branch -m failed: ${msg || `exit ${r.code}`}`);
      }
    },

    async fetch(repo, remote, branch) {
      const r = await git(
        repo,
        ["fetch", "--quiet", "--no-tags", "--", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
        FETCH_TIMEOUT_MS,
      ).catch((err: unknown) => {
        if (err instanceof CcxError && /timed out/.test(err.message)) {
          throw new CcxError(
            "unavailable",
            `could not fetch ${remote}/${branch}: no answer from ${remote} within ${FETCH_TIMEOUT_MS / 1000}s (offline?); nothing was created`,
          );
        }
        throw err;
      });
      if (r.code !== 0) {
        const lines = r.stderr.trim().split("\n").filter(Boolean);
        const why = (lines.find((l) => l.startsWith("fatal:")) ?? lines[0] ?? `exit ${r.code}`).replace(
          /^fatal:\s*/,
          "",
        );
        const missing = /couldn't find remote ref/i.test(r.stderr);
        throw new CcxError(
          missing ? "not_found" : "unavailable",
          missing
            ? `branch ${branch} does not exist on ${remote}; nothing was created`
            : `could not fetch ${remote}/${branch} (${why}): check the network, or create it without fetch; nothing was created`,
        );
      }
    },

    async upstreamGone(repo, branch) {
      const r = await git(repo, ["for-each-ref", "--format=%(upstream:track)", `refs/heads/${branch}`]);
      return r.code === 0 && r.stdout.trim() === "[gone]";
    },

    async upstreamOf(repo, branch) {
      const r = await git(repo, ["for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`]);
      const up = r.code === 0 ? r.stdout.trim() : "";
      return up || undefined;
    },

    async aheadBy(repo, branch, into) {
      const r = await git(repo, ["rev-list", "--count", `${into}..refs/heads/${branch}`, "--"]);
      const n = Number(r.stdout.trim());
      return r.code === 0 && Number.isInteger(n) ? n : undefined;
    },

    async dirtyCount(path) {
      if (!existsSync(path)) return 0;
      const r = await git(path, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
      if (r.code !== 0) throw new CcxError("internal", `git status failed: ${r.stderr.trim()}`);
      return r.stdout.split("\n").filter(Boolean).length;
    },

    async looseCommits(path) {
      if (!existsSync(path)) return 0;
      const own = await git(path, ["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"]);
      let count = own.code === 0 ? Number(own.stdout.trim()) || 0 : 0;
      if (!existsSync(join(path, ".gitmodules"))) return count;
      const each = "git rev-list --count HEAD --branches --not --remotes --tags";
      const inside = await git(path, ["submodule", "--quiet", "foreach", "--recursive", each]);
      if (inside.code !== 0) throw new CcxError("internal", `git submodule failed: ${inside.stderr.trim()}`);
      for (const n of inside.stdout.split("\n")) count += Number(n) || 0;
      return count;
    },

    async ignoredEntries(path) {
      if (!existsSync(path)) return [];
      const r = await git(path, ["status", "--porcelain", "-z", "--ignored", "--untracked-files=normal"]);
      if (r.code !== 0) throw new CcxError("internal", `git status failed: ${r.stderr.trim()}`);
      return r.stdout
        .split("\0")
        .filter((e) => e.startsWith("!! "))
        .map((e) => e.slice(3));
    },

    async validBranchName(repo, name) {
      if (!name || name.startsWith("-") || name.length > 255) return false;
      const r = await git(repo, ["check-ref-format", "--branch", name]);
      return r.code === 0 && r.stdout.trim() === name;
    },
  };
}

/**
 * Folder names whose contents are reproducible build output or caches (a conservative list): removing them loses
 * nothing a build or an install does not recreate. `.ccx` holds ccx's own turn exports (copies of the transcript).
 */
const BUILD_OUTPUT_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "target",
  ".cache",
  ".parcel-cache",
  ".turbo",
  ".gradle",
  "DerivedData",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "coverage",
  ".ccx",
]);
const BUILD_OUTPUT_FILES = /(^|\/)(\.DS_Store|[^/]+\.pyc|[^/]+\.tsbuildinfo)$/;

/** A git-ignored entry that is likely reproducible build output (inside, or being, one of BUILD_OUTPUT_DIRS). */
export function isBuildOutput(entry: string): boolean {
  const parts = entry.split("/").filter(Boolean);
  if (parts.some((p) => BUILD_OUTPUT_DIRS.has(p))) return true;
  return BUILD_OUTPUT_FILES.test(entry.replace(/\/$/, ""));
}

/**
 * A new branch name from a title slug: `<prefix><slug>` ("fix-login-redirect"), made unique against
 * `taken` with `-2`, `-3`, ….
 */
export function suggestBranchName(slug: string, prefix: string, taken: ReadonlySet<string>): string {
  const base = `${prefix}${slug}`;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const name = `${base}-${i}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Fuzzy match score of `name` for query `q` (case-insensitive), higher is better; undefined = no match. Prefix >
 * substring (earlier is better) > a word that starts with q > subsequence (tighter is better).
 */
export function fuzzyScore(name: string, q: string): number | undefined {
  const n = name.toLowerCase();
  const query = q.toLowerCase().trim();
  if (!query) return 0;
  if (n.startsWith(query)) return 4000 - n.length;
  const at = n.indexOf(query);
  if (at >= 0) {
    const wordStart = at > 0 && /[/_.-]/.test(n[at - 1] as string);
    return (wordStart ? 3000 : 2000) - at * 10 - n.length;
  }
  let pos = -1;
  let first = -1;
  for (const ch of query) {
    pos = n.indexOf(ch, pos + 1);
    if (pos < 0) return undefined;
    if (first < 0) first = pos;
  }
  return 1000 - (pos - first) * 5 - n.length;
}
