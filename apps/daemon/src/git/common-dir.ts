/**
 * Which main checkout a folder belongs to, without running git (synchronous, cheap, cached): walk up from the folder
 * to the first `.git`; a directory means a main checkout; a file (`gitdir: <main>/.git/worktrees/<name>`) means a
 * linked worktree, whose `commondir` names the shared `.git` (the same answer as `git rev-parse --git-common-dir`).
 * Used to match a session's cwd (or a folder the user picks) to a repo project when it is a linked worktree made
 * outside ccx (`git worktree add ../repo-feature`), anywhere on disk. Never touches a macOS privacy folder that is not
 * known to be accessible (folderGate).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { folderGate } from "../access";

export interface CheckoutInfo {
  /** Top level of the work tree that contains the folder. */
  top: string;
  /** Main checkout of the repository (realpath): `top` itself for a main checkout. */
  main: string;
  linked: boolean;
}

const CACHE_MAX = 512;
const cache = new Map<string, CheckoutInfo | null>();

/** The work tree containing `path` and its repository's main checkout; undefined when not in a git work tree. */
export function checkoutOf(path: string): CheckoutInfo | undefined {
  if (!isAbsolute(path) || !folderGate().mayTouch(path)) return undefined;
  const hit = cache.get(path);
  if (hit !== undefined) return hit ?? undefined;
  const found = find(path);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(path, found ?? null);
  return found;
}

/** Forget cached answers (a worktree was added, moved or removed). */
export function clearCheckoutCache(): void {
  cache.clear();
}

function find(path: string): CheckoutInfo | undefined {
  let dir: string;
  try {
    dir = realpathSync(path);
  } catch {
    return undefined;
  }
  for (let i = 0; i < 64; i++) {
    const dotGit = join(dir, ".git");
    const st = statSync(dotGit, { throwIfNoEntry: false });
    if (st?.isDirectory()) return { top: dir, main: dir, linked: false };
    if (st?.isFile()) {
      const main = mainOfLinked(dotGit);
      return main ? { top: dir, main, linked: main !== dir } : undefined;
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

/** `<wt>/.git` file → `gitdir: …/.git/worktrees/<name>` → its `commondir` → the main checkout (parent of `.git`). */
function mainOfLinked(dotGitFile: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGitFile, "utf8"));
    if (!m?.[1]) return undefined;
    const gitdir = resolve(dirname(dotGitFile), m[1]);
    if (!folderGate().mayTouch(gitdir)) return undefined;
    let common = gitdir;
    try {
      common = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim());
    } catch {
      // a submodule's gitdir has no commondir: not a linked worktree
      return undefined;
    }
    const real = realpathSync(common);
    return basename(real) === ".git" ? dirname(real) : undefined;
  } catch {
    return undefined;
  }
}
