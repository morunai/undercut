/**
 * HEAD and refs read from the files git keeps them in, for the periodic jobs: what a checkout has checked out, and
 * whether `git worktree list` can print anything new. Exact or nothing: a layout that is not plain files as described in
 * gitrepository-layout(5) (reftable, a symlink HEAD, a ref that points to another ref, no repository) is `undefined`,
 * and the caller asks git.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { folderGate } from "../access";

export interface GitDirs {
  /** The checkout's own: HEAD, index. */
  own: string;
  /** Shared by all worktrees: refs, packed-refs, config. */
  common: string;
}

/** Git folders of the checkout whose top level is `top`; undefined when it is none, or not accessible. */
export function gitDirs(top: string): GitDirs | undefined {
  if (!isAbsolute(top) || !folderGate().mayTouch(top)) return undefined;
  const dotGit = join(top, ".git");
  try {
    if (lstatSync(dotGit).isDirectory()) return { own: dotGit, common: dotGit };
    const link = /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!link) return undefined;
    const own = resolve(top, link);
    if (!folderGate().mayTouch(own)) return undefined;
    const common = resolve(own, readFileSync(join(own, "commondir"), "utf8").replace(/\n$/, ""));
    return folderGate().mayTouch(common) ? { own, common } : undefined;
  } catch {
    return undefined; // no checkout, a submodule (no commondir), or the worktree was pruned
  }
}

/** Full ref HEAD points to, or the commit of a detached one. */
function readHead(gitDir: string): { ref: string } | { commit: string } | undefined {
  const path = join(gitDir, "HEAD");
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const text = readFileSync(path, "utf8").replace(/\n$/, "");
    if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(text)) return { commit: text };
    const ref = /^ref: (refs\/heads\/[^\n]+)$/.exec(text)?.[1];
    return ref && ref !== "refs/heads/.invalid" ? { ref } : undefined; // .invalid: a reftable repository
  } catch {
    return undefined;
  }
}

/** The branch checked out at `top` (null: detached), as `git symbolic-ref HEAD`; undefined: ask git. */
export function headBranch(top: string): string | null | undefined {
  const dirs = gitDirs(top);
  const head = dirs && readHead(dirs.own);
  if (!head) return undefined;
  return "ref" in head ? head.ref.slice("refs/heads/".length) : null;
}

/** Changes with every rewrite of the file (git replaces its files; an editor may not). "-" when it does not exist. */
export function fileStamp(path: string): string {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  return s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` : "-";
}

/** Everything `git worktree list` prints about `repo` depends on; undefined: cannot tell. */
export function worktreesStamp(repo: string): string | undefined {
  const dirs = gitDirs(repo);
  if (!dirs) return undefined;
  const { common } = dirs;
  const parts = [common, fileStamp(join(common, "config")), fileStamp(join(common, "config.worktree"))];
  let packed: string | undefined;
  const add = (gitDir: string): boolean => {
    const head = readHead(gitDir);
    if (!head) return false;
    if ("commit" in head) {
      parts.push(head.commit);
      return true;
    }
    let tip: string;
    try {
      tip = readFileSync(join(common, head.ref), "utf8");
      if (!/^[0-9a-f]{40,64}\n?$/.test(tip)) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
      packed ??= fileStamp(join(common, "packed-refs"));
      tip = packed;
    }
    parts.push(head.ref, tip);
    return true;
  };
  try {
    if (!add(common)) return undefined;
    let names: string[] = [];
    try {
      names = readdirSync(join(common, "worktrees")).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    for (const name of names) {
      const own = join(common, "worktrees", name);
      parts.push(name, readFileSync(join(own, "gitdir"), "utf8"));
      if (!add(own)) return undefined;
    }
  } catch {
    return undefined;
  }
  return parts.join("\n");
}
