/** Integration tests against real git in throwaway repos under the per-run temp dir. */
import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import type { WorktreeManager } from "../interfaces";
import { tempDir } from "../testing";
import { createWorktreeManager, defaultWorktreePath, deleteBranchIfMerged, slugify } from "./worktrees";

const wm: WorktreeManager = createWorktreeManager();
let root: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(cwd: string, file: string, content = file): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", `add ${file}`);
}

async function expectCcxError(p: Promise<unknown>, code: string): Promise<CcxError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code as CcxError["code"]);
  return err as CcxError;
}

beforeEach(() => {
  root = realpathSync(tempDir("git-"));
  repo = join(root, "my-repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "README.md");
});

describe("defaultWorktreePath / slugify", () => {
  test("sibling hidden dir by default, configurable root", () => {
    expect(defaultWorktreePath("/src/app", "fix-cart")).toBe("/src/.ccx-worktrees/app/fix-cart");
    expect(defaultWorktreePath("/src/app/", "x")).toBe("/src/.ccx-worktrees/app/x");
    expect(defaultWorktreePath("/src/app", "x", "/wt")).toBe("/wt/app/x");
    for (const bad of ["", "../x", "a/b", "A", "-x"]) expect(() => defaultWorktreePath("/r", bad)).toThrow(CcxError);
  });

  test("slugify", () => {
    expect(slugify("Fix the cart!")).toBe("fix-the-cart");
    expect(slugify("  Café — résumé ")).toBe("cafe-resume");
    expect(slugify("../../etc/passwd")).toBe("etc-passwd");
    expect(slugify("!!!")).toBe("thread");
    expect(slugify("a".repeat(100)).length).toBe(40);
  });
});

describe("WorktreeManager (real git)", () => {
  test("isRepo and defaultBranch", async () => {
    expect(await wm.isRepo(repo)).toBe(true);
    expect(await wm.isRepo(root)).toBe(false);
    expect(await wm.isRepo(join(root, "missing"))).toBe(false);
    expect(await wm.defaultBranch(repo)).toBe("main");
    git(repo, "checkout", "-q", "--detach");
    expect(await wm.defaultBranch(repo)).toBe("main");
  });

  test("defaultBranch is the main checkout's branch even when asked from a worktree", async () => {
    const path = defaultWorktreePath(repo, "feat");
    await wm.add(repo, "ccx/feat", path);
    expect(await wm.defaultBranch(path)).toBe("main");
  });

  test("add creates branch + worktree without touching the main checkout", async () => {
    const path = defaultWorktreePath(repo, "fix-cart");
    await wm.add(repo, "ccx/fix-cart", path);
    expect(existsSync(join(path, "README.md"))).toBe(true);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ccx/fix-cart");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    const list = await wm.list(repo);
    expect(list.map((w) => w.branch)).toEqual(["main", "ccx/fix-cart"]);
    expect(list[1]?.path).toBe(path);
    expect(list[1]?.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("add from a baseRef and checkout of an existing branch", async () => {
    const base = git(repo, "rev-parse", "HEAD");
    commit(repo, "second.txt");
    const a = join(root, "wt", "a");
    await wm.add(repo, "from-base", a, { baseRef: base });
    expect(git(a, "rev-parse", "HEAD")).toBe(base);
    git(repo, "branch", "existing");
    const b = join(root, "wt", "b");
    await wm.add(repo, "existing", b, { createBranch: false });
    expect(git(b, "rev-parse", "--abbrev-ref", "HEAD")).toBe("existing");
  });

  test("add conflicts and validation", async () => {
    const path = join(root, "wt", "one");
    await wm.add(repo, "one", path);
    await expectCcxError(wm.add(repo, "one", join(root, "wt", "two")), "conflict"); // branch exists
    await expectCcxError(wm.add(repo, "other", path), "conflict"); // path exists
    await expectCcxError(wm.add(repo, "one", join(root, "wt", "three"), { createBranch: false }), "conflict"); // checked out
    await expectCcxError(wm.add(repo, "nope", join(root, "wt", "four"), { createBranch: false }), "not_found");
    await expectCcxError(wm.add(repo, "x", join(root, "wt", "five"), { baseRef: "does-not-exist" }), "not_found");
    await expectCcxError(wm.add(repo, "x", join(root, "wt", "six"), { baseRef: "--orphan" }), "bad_request");
    for (const bad of ["-b", "a..b", "a b", "@{-1}", "x~1", ""]) {
      await expectCcxError(wm.add(repo, bad, join(root, "wt", "bad")), "bad_request");
    }
    await expectCcxError(wm.add(repo, "y", "relative/path"), "bad_request");
    await expectCcxError(wm.add(root, "y", join(root, "wt", "seven")), "bad_request"); // not a repo
    await expectCcxError(wm.add(join(root, "missing"), "y", join(root, "wt", "eight")), "not_found");
    expect(existsSync(join(root, "wt", "bad"))).toBe(false);
  });

  test("add in a repository with no commit yet says so", async () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    git(empty, "init", "-q", "-b", "main");
    const err = await expectCcxError(wm.add(empty, "x", join(root, "wt", "x"), { baseRef: "main" }), "conflict");
    expect(err.message).toContain("no commit yet");
    expect(existsSync(join(root, "wt", "x"))).toBe(false);
  });

  test("add keeps the worktree when a post-checkout hook fails", async () => {
    const hooks = join(repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho x already exists >&2\nexit 1\n", { mode: 0o755 });
    git(repo, "config", "core.hooksPath", hooks);
    const path = join(root, "wt", "hooked");
    await wm.add(repo, "hooked", path);
    expect((await wm.list(repo)).some((w) => w.branch === "hooked" && w.path === path)).toBe(true);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("hooked");
    git(repo, "branch", "plain");
    const other = join(root, "wt", "plain");
    await wm.add(repo, "plain", other, { createBranch: false });
    expect(existsSync(join(other, "README.md"))).toBe(true);
  });

  test("remove: clean, dirty needs force, main worktree refused, already-deleted dir pruned", async () => {
    const clean = join(root, "wt", "clean");
    await wm.add(repo, "clean", clean);
    await wm.remove(repo, clean);
    expect(existsSync(clean)).toBe(false);
    expect((await wm.list(repo)).length).toBe(1);

    const dirty = join(root, "wt", "dirty");
    await wm.add(repo, "dirty", dirty);
    writeFileSync(join(dirty, "scratch.txt"), "x");
    await expectCcxError(wm.remove(repo, dirty), "conflict");
    expect(existsSync(join(dirty, "scratch.txt"))).toBe(true);
    await wm.remove(repo, dirty, { force: true });
    expect(existsSync(dirty)).toBe(false);

    const gone = join(root, "wt", "gone");
    await wm.add(repo, "gone", gone);
    rmSync(gone, { recursive: true, force: true });
    await wm.remove(repo, gone);
    expect((await wm.list(repo)).map((w) => w.branch)).toEqual(["main"]);

    await expectCcxError(wm.remove(repo, repo, { force: true }), "bad_request");
    await expectCcxError(wm.remove(repo, join(root, "wt", "never")), "not_found");
    expect(existsSync(join(repo, "README.md"))).toBe(true);
  });

  test("isDirty: modified and untracked files count, ignored files do not", async () => {
    const wt = join(root, "wt-dirty");
    await wm.add(repo, "dirty", wt);
    expect(await wm.isDirty(wt)).toBe(false);
    writeFileSync(join(wt, ".gitignore"), "build/\n");
    expect(await wm.isDirty(wt)).toBe(true);
    git(wt, "add", ".gitignore");
    git(wt, "commit", "-q", "-m", "ignore");
    mkdirSync(join(wt, "build"));
    writeFileSync(join(wt, "build", "out"), "x");
    expect(await wm.isDirty(wt)).toBe(false);
    writeFileSync(join(wt, "README.md"), "changed");
    expect(await wm.isDirty(wt)).toBe(true);
    await expectCcxError(wm.isDirty(join(root, "nope")), "not_found");
  });

  test("isMerged against the default branch or an explicit ref", async () => {
    const path = join(root, "wt", "feat");
    await wm.add(repo, "feat", path);
    expect(await wm.isMerged(repo, "feat")).toBe(true); // no new commits
    commit(path, "feat.txt");
    expect(await wm.isMerged(repo, "feat")).toBe(false);
    git(repo, "merge", "-q", "--no-ff", "-m", "merge feat", "feat");
    expect(await wm.isMerged(repo, "feat")).toBe(true);
    git(repo, "branch", "old", "HEAD~1");
    expect(await wm.isMerged(repo, "feat", "old")).toBe(false);
    await expectCcxError(wm.isMerged(repo, "missing"), "not_found");
    await expectCcxError(wm.isMerged(repo, "feat", "missing"), "not_found");
  });

  test("deleteBranch refuses unmerged unless forced; refuses checked-out branches", async () => {
    const path = join(root, "wt", "work");
    await wm.add(repo, "work", path);
    commit(path, "work.txt");
    await expectCcxError(wm.deleteBranch(repo, "work", { force: true }), "conflict"); // still checked out
    await wm.remove(repo, path);
    await expectCcxError(wm.deleteBranch(repo, "work"), "branch_unmerged");
    expect(git(repo, "branch", "--list", "work")).toContain("work");
    await wm.deleteBranch(repo, "work", { force: true });
    expect(git(repo, "branch", "--list", "work")).toBe("");
    await expectCcxError(wm.deleteBranch(repo, "work"), "not_found");
  });

  test("deleteBranch of a merged branch works even when main checkout HEAD is elsewhere", async () => {
    git(repo, "branch", "merged");
    git(repo, "checkout", "-q", "-b", "elsewhere");
    commit(repo, "x.txt");
    git(repo, "checkout", "-q", "main");
    await wm.deleteBranch(repo, "merged");
    expect(git(repo, "branch", "--list", "merged")).toBe("");
  });

  test("deleteBranchIfMerged: deleted / needs_confirmation / missing", async () => {
    git(repo, "branch", "done");
    expect(await deleteBranchIfMerged(wm, repo, "done")).toEqual({ status: "deleted", branch: "done" });

    const path = join(root, "wt", "wip");
    await wm.add(repo, "wip", path);
    commit(path, "wip.txt");
    await wm.remove(repo, path);
    expect(await deleteBranchIfMerged(wm, repo, "wip")).toEqual({
      status: "needs_confirmation",
      branch: "wip",
      into: "main",
      reason: "unmerged",
    });
    expect(git(repo, "branch", "--list", "wip")).toContain("wip");

    expect(await deleteBranchIfMerged(wm, repo, "never")).toEqual({ status: "missing", branch: "never" });
  });

  test("ignores GIT_DIR from the environment", async () => {
    const other = join(root, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "trunk");
    commit(other, "o.txt");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      expect(await wm.defaultBranch(repo)).toBe("main");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});
