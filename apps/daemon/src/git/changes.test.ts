/** Changed files against real git in throwaway repos under the per-run temp dir. */
import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { exec } from "../tmux/exec";
import { CHANGED_FILES_MAX, parseNumstat, readChanges } from "./changes";

let repo: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(file: string, content: string): void {
  writeFileSync(join(repo, file), content);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `write ${file}`);
}

const lines = (n: number) => "line\n".repeat(n);

beforeEach(() => {
  repo = join(realpathSync(tempDir("changes-")), "shop");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  commit("a.txt", lines(10));
});

describe("readChanges", () => {
  test("a branch: commits, uncommitted and untracked work against where it left the default branch", async () => {
    git(repo, "checkout", "-q", "-b", "feature/x");
    commit("b.txt", lines(3));
    // The default branch goes on: not this branch's work.
    git(repo, "checkout", "-q", "main");
    commit("other.txt", lines(50));
    git(repo, "checkout", "-q", "feature/x");
    writeFileSync(join(repo, "a.txt"), lines(8));
    writeFileSync(join(repo, "new file é.txt"), "one\ntwo");
    writeFileSync(join(repo, ".git", "info", "exclude"), "ignored.txt\n");
    writeFileSync(join(repo, "ignored.txt"), lines(9));

    expect(await readChanges(repo, 7)).toEqual({
      folder: repo,
      branch: "feature/x",
      base: "main",
      files: [
        { path: "a.txt", added: 0, removed: 2, uncommitted: true },
        { path: "b.txt", added: 3, removed: 0 },
        { path: "new file é.txt", added: 2, removed: 0, uncommitted: true },
      ],
      fileCount: 3,
      added: 5,
      removed: 2,
      uncommitted: { files: 2, added: 2, removed: 2 },
      readAt: 7,
    });
  });

  test("a local default branch that is behind origin does not count others' commits", async () => {
    const old = git(repo, "rev-parse", "HEAD");
    commit("theirs.txt", lines(20));
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "checkout", "-q", "-b", "feature/y");
    git(repo, "branch", "-f", "main", old);
    commit("mine.txt", lines(1));
    const c = await readChanges(repo, 0);
    expect(c).toMatchObject({ base: "main", fileCount: 1, added: 1, files: [{ path: "mine.txt" }] });
  });

  test("the default branch itself: against origin's copy, or only what is not committed", async () => {
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    commit("local.txt", lines(4));
    expect(await readChanges(repo, 0)).toMatchObject({ base: "origin/main", added: 4, uncommitted: { files: 0 } });
    git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    writeFileSync(join(repo, "a.txt"), lines(11));
    const c = await readChanges(repo, 0);
    expect(c.base).toBeUndefined();
    expect(c).toMatchObject({ fileCount: 1, added: 1, removed: 0, uncommitted: { files: 1, added: 1, removed: 0 } });
  });

  test("renames, deletions, binaries and links; detached; before the first commit", async () => {
    commit("gone.txt", lines(2));
    git(repo, "checkout", "-q", "--detach");
    renameSync(join(repo, "a.txt"), join(repo, "moved.txt"));
    rmSync(join(repo, "gone.txt"));
    git(repo, "add", "-A");
    writeFileSync(join(repo, "z.bin"), new Uint8Array([1, 0, 2]));
    symlinkSync("/nowhere", join(repo, "link"));
    const c = await readChanges(repo, 0);
    expect(c.branch).toBeUndefined();
    expect(c.files).toEqual([
      { path: "gone.txt", added: 0, removed: 2, uncommitted: true },
      { path: "link", uncommitted: true },
      { path: "moved.txt", added: 0, removed: 0, uncommitted: true },
      { path: "z.bin", uncommitted: true },
    ]);

    const fresh = realpathSync(tempDir("fresh-"));
    git(fresh, "init", "-q", "-b", "main");
    writeFileSync(join(fresh, "staged.txt"), lines(2));
    git(fresh, "add", "-A");
    expect(await readChanges(fresh, 0)).toMatchObject({ branch: "main", fileCount: 1, added: 2 });
  });

  test("lists a bounded number of files, counts all; a huge file is not read", async () => {
    for (let i = 0; i < CHANGED_FILES_MAX + 5; i++) writeFileSync(join(repo, `f${i}`), "x\n");
    writeFileSync(join(repo, "huge.log"), "x\n".repeat(600 * 1024));
    const c = await readChanges(repo, 0);
    expect(c.files).toHaveLength(CHANGED_FILES_MAX);
    expect(c).toMatchObject({ fileCount: CHANGED_FILES_MAX + 6, added: CHANGED_FILES_MAX + 5, partial: true });
  });

  test("changes nothing, not even the index, and runs no command of the repository", async () => {
    const ran = join(repo, ".git", "ran");
    const script = join(repo, ".git", "tool");
    writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    git(repo, "config", "diff.external", script);
    git(repo, "config", "core.fsmonitor", script);
    writeFileSync(join(repo, "a.txt"), lines(10)); // same content, new times: git would like to refresh its index
    utimesSync(join(repo, "a.txt"), 1_700_000_000, 1_700_000_000); // well apart from the index's own time
    const index = () => readFileSync(join(repo, ".git", "index")).toString("hex");
    const before = index();
    expect(await readChanges(repo, 0)).toMatchObject({ fileCount: 0 });
    expect(index()).toBe(before);
    expect(() => statSync(ran)).toThrow();
  });
});

test("parseNumstat drops an entry cut by the output limit", () => {
  expect([...parseNumstat("1\t2\ta b\x003\t0\t\0old\0new\0-\t-\tpic.png\x009\t9\tcu")]).toEqual([
    ["a b", { added: 1, removed: 2 }],
    ["new", { added: 3, removed: 0 }],
    ["pic.png", {}],
  ]);
  expect(parseNumstat("1\t1\t\0old\0ne").size).toBe(0);
});

test("exec stops reading at maxBytes", async () => {
  const r = await exec(["yes"], { maxBytes: 100_000 });
  expect(r.cut).toBe(true);
  expect(r.stdout.length).toBeGreaterThanOrEqual(100_000);
  expect((await exec(["echo", "hi"], { maxBytes: 100 })).stdout).toBe("hi\n");
});
