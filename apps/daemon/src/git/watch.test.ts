import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { createBranchGit } from "./branches";
import { headBranch, worktreesStamp } from "./head";
import { FULL_STATUS_MS, WorktreeWatch } from "./watch";
import { createWorktreeManager } from "./worktrees";

let repo: string;
let wt: string;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

function makeRepo(name = "repo", ...init: string[]): string {
  const path = join(realpathSync(tempDir("watch-")), name);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main", ...init);
  writeFileSync(join(path, "a.txt"), "a\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "init");
  return path;
}

beforeEach(() => {
  repo = makeRepo();
  wt = join(repo, "..", "wt");
  git(repo, "worktree", "add", "-q", "-b", "feature/x", wt);
});

describe("headBranch", () => {
  const manager = createWorktreeManager();
  const branches = createBranchGit();
  /** What the file says and what git says, when the file can tell. */
  const both = async (path: string) => [headBranch(path), (await branches.head(path)).branch];

  test("main checkout and linked worktree: branches, renames, detached HEAD, an unborn branch", async () => {
    expect(await both(repo)).toEqual(["main", "main"]);
    expect(await both(wt)).toEqual(["feature/x", "feature/x"]);
    git(wt, "branch", "-m", "feature/y");
    expect(await both(wt)).toEqual(["feature/y", "feature/y"]);
    // A tag of the same name does not change the branch's.
    git(repo, "tag", "feature/y");
    expect(await both(wt)).toEqual(["feature/y", "feature/y"]);
    git(wt, "checkout", "-q", "--detach");
    expect(await both(wt)).toEqual([null, null]);
    git(wt, "checkout", "-q", "--orphan", "fresh");
    expect(await both(wt)).toEqual(["fresh", "fresh"]);
  });

  test("says nothing where only git knows: reftable, a symlink HEAD, a pruned worktree, no checkout", async () => {
    const table = makeRepo("table", "--ref-format=reftable");
    expect(headBranch(table)).toBeUndefined();
    expect((await branches.head(table)).branch).toBe("main");
    expect(worktreesStamp(table)).toBeUndefined();
    expect(headBranch(join(repo, ".."))).toBeUndefined();
    expect(headBranch("relative")).toBeUndefined();
    mkdirSync(join(repo, "sub"));
    expect(headBranch(join(repo, "sub"))).toBeUndefined();
    const head = join(repo, ".git", "HEAD");
    renameSync(head, `${head}.real`);
    symlinkSync("refs/heads/main", head);
    expect(headBranch(repo)).toBeUndefined();
    rmSync(head);
    renameSync(`${head}.real`, head);
    rmSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    expect(headBranch(wt)).toBeUndefined();
    await expect(manager.isDirty(wt)).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("WorktreeWatch", () => {
  const manager = createWorktreeManager();
  let now: number;
  let lists: number;
  let statuses: number;
  let watched: WorktreeWatch;

  beforeEach(() => {
    now = 1000;
    lists = 0;
    statuses = 0;
    watched = new WorktreeWatch({
      git: {
        list: (path) => {
          lists++;
          return manager.list(path);
        },
        isDirty: (path) => {
          statuses++;
          return manager.isDirty(path);
        },
      },
      now: () => now,
    });
  });
  afterEach(() => watched.stop());

  test("git worktree list runs again exactly when its answer may differ", async () => {
    /** The answer is git's, and it took `runs` runs. */
    const expectList = async (runs: number) => {
      const before = lists;
      expect(await watched.list(repo)).toEqual(await manager.list(repo));
      expect(lists - before).toBe(runs);
    };
    await expectList(1);
    await expectList(0);
    // Callers may change their copy.
    ((await watched.list(repo))[1] as { branch?: string }).branch = "mine";
    await expectList(0);
    writeFileSync(join(wt, "b.txt"), "b\n");
    git(wt, "add", ".");
    await expectList(0);
    git(wt, "commit", "-qm", "b"); // another commit in HEAD
    await expectList(1);
    git(repo, "pack-refs", "--all");
    await expectList(1);
    await expectList(0);
    git(wt, "commit", "-q", "--allow-empty", "-m", "c");
    await expectList(1);
    git(wt, "branch", "-m", "feature/z");
    await expectList(1);
    git(wt, "checkout", "-q", "--detach");
    await expectList(1);
    git(repo, "worktree", "add", "-q", join(repo, "..", "wt2"));
    await expectList(1);
    git(repo, "worktree", "move", wt, join(repo, "..", "moved"));
    await expectList(1);
    git(repo, "worktree", "remove", join(repo, "..", "wt2"));
    await expectList(1);
    await expectList(0);
  });

  test("a repository whose refs are not files is listed every time", async () => {
    const table = makeRepo("table", "--ref-format=reftable");
    await watched.list(table);
    await watched.list(table);
    expect(lists).toBe(2);
  });

  // Watches are trusted on the home folder's volume; HOME of the tests is next to these folders.
  test.if(process.platform === "darwin")(
    "git status runs again only after a change, and then at once",
    async () => {
      /**
       * Asks as the 30 s timer does, until no run was needed. Not at once: git status writes the index anew each time
       * while a file is as young as the index, to the second.
       */
      const settle = async () => {
        for (let i = 0; i < 50; i++) {
          now += 6000;
          const before = statuses;
          const dirty = await watched.isDirty(wt);
          if (statuses === before) return dirty;
          await Bun.sleep(100);
        }
        throw new Error("git status every time");
      };
      /** After `change` the next answers are git's; the event may take a moment. */
      const expectSeen = async (change: () => void, dirty: boolean) => {
        expect(await settle()).toBe(!dirty);
        change();
        const deadline = Date.now() + 5000;
        while ((await watched.isDirty(wt)) !== dirty && Date.now() < deadline) await Bun.sleep(10);
        expect(await watched.isDirty(wt)).toBe(dirty);
        expect(await settle()).toBe(dirty);
      };
      // The first runs: the watch may have started after them.
      expect(await watched.isDirty(wt)).toBe(false);
      expect(await watched.isDirty(wt)).toBe(false);
      expect(statuses).toBe(2);
      await expectSeen(() => writeFileSync(join(wt, "a.txt"), "A\n"), true); // in place, same size
      await expectSeen(() => writeFileSync(join(wt, "a.txt"), "a\n"), false);
      await expectSeen(() => writeFileSync(join(wt, "new.txt"), ""), true);
      // Nothing in the worktree changes from here on: only the index, the commit, the excludes.
      await expectSeen(() => writeFileSync(join(repo, ".git", "info", "exclude"), "new.txt\na.txt\n"), false);
      await expectSeen(() => git(wt, "rm", "-q", "--cached", "a.txt"), true);
      await expectSeen(() => git(wt, "commit", "-qm", "gone"), false);
      // Settled: many asks, no run, until the safety net.
      const before = statuses;
      for (let i = 0; i < 10; i++) await watched.isDirty(wt);
      expect(statuses).toBe(before);
      now += FULL_STATUS_MS;
      await watched.isDirty(wt);
      expect(statuses).toBe(before + 1);
    },
    60_000,
  );

  test("git status runs every time with submodules, and while watches come and go", async () => {
    writeFileSync(join(wt, ".gitmodules"), "");
    for (let i = 0; i < 3; i++) {
      now += 6000;
      await watched.isDirty(wt);
    }
    expect(statuses).toBe(3);
    rmSync(join(wt, ".gitmodules"));
    const other = join(repo, "..", "other");
    git(repo, "worktree", "add", "-q", other);
    for (let i = 0; i < 3; i++) await watched.isDirty(wt);
    now += 4000;
    await watched.isDirty(other); // its watch restarts the stream of all
    const before = statuses;
    now += 4000;
    await watched.isDirty(wt);
    now += 1000;
    await watched.isDirty(wt);
    expect(statuses).toBe(before + 2);
  });

  test("a failing git status is asked again, a removed worktree is let go", async () => {
    rmSync(wt, { recursive: true });
    await expect(watched.isDirty(wt)).rejects.toBeDefined();
    await expect(watched.isDirty(wt)).rejects.toBeDefined();
    expect(statuses).toBe(2);
    expect(existsSync(wt)).toBe(false);
  });
});
