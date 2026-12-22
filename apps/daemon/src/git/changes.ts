/**
 * What the work in a checkout changed (GET /v1/threads/:id/changes), read with git and nothing else: the files as they
 * are now against the point where the branch left the default branch, and what no commit holds yet. Reads only: no
 * optional locks (a session's own git never waits for it), no external diff or textconv, no fsmonitor hook. Every
 * command has a deadline and an output limit; past a limit the counts are lower bounds (`partial`).
 */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { ChangedFile, ThreadChanges } from "@ccx/protocol";
import { CcxError } from "../errors";
import { createBranchGit } from "./branches";
import { runGit } from "./worktrees";

/** Files listed at most (ThreadChanges.files); all are counted. */
export const CHANGED_FILES_MAX = 500;
const TIMEOUT_MS = 10_000;
const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
/** Untracked files have no diff: their lines are counted here, up to this many bytes a file and in all, and files. */
const UNTRACKED_FILE_MAX = 1024 * 1024;
const UNTRACKED_ALL_MAX = 16 * 1024 * 1024;
const UNTRACKED_COUNTED_MAX = 2000;

/** `git diff` writes the index again when only times changed, --no-optional-locks or not, unless told not to. */
const QUIET = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const NUMSTAT = ["diff", "--numstat", "-z", "-M", "--no-relative", "--no-ext-diff", "--no-textconv"];

/** Lines of one file; none of a binary one. */
interface Count {
  added?: number;
  removed?: number;
}

/** `git diff --numstat -z`: `12\t3\tpath\0`, a rename `1\t1\t\0old\0new\0`, a binary file `-\t-\tpath\0`. */
export function parseNumstat(out: string): Map<string, Count> {
  const files = new Map<string, Count>();
  const fields = out.split("\0");
  // What follows the last NUL is empty, or an entry cut by the output limit.
  for (let i = 0; i < fields.length - 1; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i] as string);
    if (!m) continue;
    let path = m[3] as string;
    if (path === "") {
      i += 2;
      if (i >= fields.length - 1) break;
      path = fields[i] as string;
    }
    files.set(path, m[1] === "-" ? {} : { added: Number(m[1]), removed: Number(m[2]) });
  }
  return files;
}

/** The changes in the checkout whose top level is `top`. */
export async function readChanges(top: string, now: number, gitBin = "git"): Promise<ThreadChanges> {
  const git = createBranchGit(gitBin);
  let partial = false;
  const run = async (args: readonly string[]) => {
    const r = await runGit(gitBin, top, [...QUIET, ...args], { timeoutMs: TIMEOUT_MS, maxBytes: OUTPUT_MAX_BYTES });
    if (r.cut) partial = true;
    else if (r.code !== 0) throw new CcxError("internal", `git ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };

  const head = await git.head(top);
  const base = head.commit === undefined ? undefined : await forkPoint(top, head.branch);
  // Before the first commit everything git knows about is uncommitted.
  const untracked = run(["ls-files", "-z", "--others", "--exclude-standard", ...(head.commit ? [] : ["--cached"])]);
  const [uncommitted, sinceBase, others] = await Promise.all([
    head.commit ? run([...NUMSTAT, "HEAD", "--"]).then(parseNumstat) : new Map<string, Count>(),
    base ? run([...NUMSTAT, base.commit, "--"]).then(parseNumstat) : undefined,
    untracked,
  ]);
  const all = sinceBase ?? new Map(uncommitted);
  let budget = UNTRACKED_ALL_MAX;
  for (const [i, path] of others.split("\0").slice(0, -1).entries()) {
    const max = Math.min(budget, UNTRACKED_FILE_MAX);
    const count = i < UNTRACKED_COUNTED_MAX ? await countLines(join(top, path), max) : "large";
    if (count === "large") partial = true;
    else budget -= count.bytes;
    const lines = count === "large" || count.lines === undefined ? {} : { added: count.lines, removed: 0 };
    uncommitted.set(path, lines);
    all.set(path, lines);
  }

  const total = (files: Map<string, Count>) => {
    const sum = { files: files.size, added: 0, removed: 0 };
    for (const f of files.values()) {
      sum.added += f.added ?? 0;
      sum.removed += f.removed ?? 0;
    }
    return sum;
  };
  const files = [...all]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .slice(0, CHANGED_FILES_MAX)
    .map(([path, count]): ChangedFile => ({ path, ...count, ...(uncommitted.has(path) ? { uncommitted: true } : {}) }));
  const { files: fileCount, added, removed } = total(all);
  return {
    folder: top,
    ...(head.branch ? { branch: head.branch } : {}),
    ...(base ? { base: base.name } : {}),
    files,
    fileCount,
    added,
    removed,
    uncommitted: total(uncommitted),
    ...(partial ? { partial } : {}),
    readAt: now,
  };

  /**
   * Where HEAD left the default branch: the nearest of its local and its remote copy (either may be behind). On the
   * default branch itself only the remote copy says anything.
   */
  async function forkPoint(repo: string, branch: string | null): Promise<{ name: string; commit: string } | undefined> {
    const found = await git.defaultBranch(repo);
    if (!found) return undefined;
    const name = found.replace(/^origin\//, "");
    const refs: string[] = [];
    if (branch !== name && (await git.localBranchExists(repo, name))) refs.push(`refs/heads/${name}`);
    if (await git.remoteBranchExists(repo, `origin/${name}`)) refs.push(`refs/remotes/origin/${name}`);
    if (refs.length === 0) return undefined;
    // Of several commits: the best common ancestor of HEAD and all of them together.
    const r = await runGit(gitBin, repo, [...QUIET, "merge-base", "HEAD", ...refs], { timeoutMs: TIMEOUT_MS });
    const commit = r.stdout.trim();
    if (r.code !== 0 || !commit) return undefined; // nothing in common
    return { name: refs[0]?.startsWith("refs/heads/") ? name : `origin/${name}`, commit };
  }
}

/** Lines of a file as git counts them; no lines: binary, a link, or gone. `large`: more than `max` bytes. */
async function countLines(path: string, max: number): Promise<{ lines?: number; bytes: number } | "large"> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile()) return { bytes: 0 };
    if (stat.size > max) return "large";
    const bytes = await Bun.file(path).bytes();
    if (bytes.subarray(0, 8000).includes(0)) return { bytes: bytes.length };
    let lines = 0;
    for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) lines++;
    if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) lines++;
    return { lines, bytes: bytes.length };
  } catch {
    return { bytes: 0 };
  }
}
