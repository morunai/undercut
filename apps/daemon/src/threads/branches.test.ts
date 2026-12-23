/**
 * Branches (docs/api-changes-2026-12.md "Branches"): choosing / naming the branch of a new worktree, the branch list,
 * tracking branch changes inside a worktree (ownership through renames), rename-branch and move-worktree. Real git in
 * temp repos (a bare repo stands in for `origin`), real tmux on a private socket, the fake claude.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import { createWorktreeManager, folderNameForBranch, fuzzyScore } from "../git";
import { createIdProvider } from "../ids";
import { createStore, type SqliteStore } from "../store";
import { fakeClaudeBin, tempDir } from "../testing";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket } from "../tmux/testkit";
import { BranchTracker } from "./branch-tracker";
import type { LaunchContext } from "./launch";
import { DaemonThreadService, type ThreadServiceDeps } from "./service";

setDefaultTimeout(30_000);

const socket = privateSocket("brn");
const tmux = createTmuxServer({ socket, sessionName: "ccxbrn", submitDelayMs: 30 });
const wm = createWorktreeManager();
const ctx: LaunchContext = { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home: tempDir("brn-home-") };

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let svc: DaemonThreadService;
let repo: string;
let origin: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeService(over: Partial<ThreadServiceDeps> = {}): DaemonThreadService {
  return new DaemonThreadService({
    store,
    tmux,
    worktrees: wm,
    bus,
    ids: createIdProvider(),
    clock: systemClock,
    launch: ctx,
    trustProbe: false,
    ...over,
  });
}

async function expectCode(p: Promise<unknown>, code: CcxError["code"], text?: string): Promise<CcxError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
  if (text) expect((err as CcxError).message).toContain(text);
  return err as CcxError;
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

beforeEach(() => {
  store = createStore({ path: ":memory:", clock: systemClock });
  bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = makeService();
  const root = realpathSync(tempDir("brn-"));
  // origin: a bare repo with main + a pushed feature branch; the project is a clone of it.
  origin = join(root, "origin.git");
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "hi");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "branch", "remote-only");
  spawnSync("git", ["clone", "-q", "--bare", seed, origin]);
  repo = join(root, "app");
  spawnSync("git", ["clone", "-q", origin, repo]);
});

afterAll(() => killTestServer(socket));

describe("helpers", () => {
  test("folder names from branches; fuzzy ranking", () => {
    expect(folderNameForBranch("feature/Login-Fix")).toBe("feature-login-fix");
    expect(folderNameForBranch("fix/12-cart.total")).toBe("fix-12-cart.total");
    expect(folderNameForBranch("..//")).toBe("worktree");
    expect(fuzzyScore("feature/login", "feat")).toBeGreaterThan(fuzzyScore("my-feature", "feat") as number);
    expect(fuzzyScore("my-feature", "feat")).toBeGreaterThan(fuzzyScore("fxexaxt", "feat") as number);
    expect(fuzzyScore("main", "xyz")).toBeUndefined();
  });
});

describe("new worktree: branch choice and folder", () => {
  test("default name from the title (no prefix), folder from the branch, numbered when taken", async () => {
    const { project, thread: a } = await svc.createThread({
      repoPath: repo,
      worktree: true,
      title: "Fix login redirect",
    });
    expect(a).toMatchObject({ branch: "fix-login-redirect", ownsWorktree: true, ownsBranch: true });
    expect(a.worktreePath).toBe(join(repo, "..", ".ccx-worktrees", "app", "fix-login-redirect"));
    const { thread: b } = await svc.createThread({
      projectId: project.id,
      worktree: true,
      title: "Fix login redirect",
    });
    expect(b.branch).toBe("fix-login-redirect-2");
    const { thread: c } = await svc.createThread({ projectId: project.id, branch: "feature/Login" });
    expect(c.worktreePath).toBe(join(repo, "..", ".ccx-worktrees", "app", "feature-login"));
    // A folder already on disk with that name: the next number.
    mkdirSync(join(repo, "..", ".ccx-worktrees", "app", "feature-x"), { recursive: true });
    const { thread: d } = await svc.createThread({ projectId: project.id, branch: "feature/x" });
    expect(d.worktreePath?.endsWith("/feature-x-2")).toBe(true);
    // Configured prefix.
    const prefixed = makeService({ branchPrefix: "ccx/" });
    const { thread: e } = await prefixed.createThread({ projectId: project.id, worktree: true, title: "Tidy" });
    expect(e.branch).toBe("ccx/tidy");
    expect(e.worktreePath?.endsWith("/ccx-tidy")).toBe(true);
  });

  test("invalid and existing names are refused with clear errors; nothing is created", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    await expectCode(svc.createThread({ projectId: project.id, branch: "bad..name" }), "bad_request", "invalid branch");
    await expectCode(svc.createThread({ projectId: project.id, branch: "-x" }), "bad_request");
    await expectCode(svc.createThread({ projectId: project.id, branch: "main" }), "conflict", "already exists");
    await expectCode(
      svc.createThread({ projectId: project.id, branch: "main", useExistingBranch: true }),
      "conflict",
      `branch main is already checked out in ${repo}`,
    );
    await expectCode(
      svc.createThread({ projectId: project.id, branch: "x", useExistingBranch: true, baseRef: "main" }),
      "bad_request",
    );
    await expectCode(svc.createThread({ projectId: project.id, useExistingBranch: true }), "bad_request");
    await expectCode(svc.createThread({ projectId: project.id, branch: "nope", useExistingBranch: true }), "not_found");
    await expectCode(svc.createThread({ projectId: project.id, worktree: false, fetch: true }), "bad_request");
    expect(store.listThreads()).toEqual([]);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("useExistingBranch: a local branch is checked out, never owned; a remote one gets a tracking branch", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    git(repo, "branch", "mine");
    const { thread: local } = await svc.createThread({
      projectId: project.id,
      branch: "mine",
      useExistingBranch: true,
    });
    expect(local).toMatchObject({ branch: "mine", ownsWorktree: true });
    expect(local.ownsBranch).toBeUndefined();
    expect(git(local.worktreePath as string, "branch", "--show-current")).toBe("mine");
    await expectCode(
      svc.createThread({ projectId: project.id, branch: "mine", useExistingBranch: true }),
      "conflict",
      `already checked out in ${local.worktreePath}`,
    );

    const { thread: remote } = await svc.createThread({
      projectId: project.id,
      branch: "origin/remote-only",
      useExistingBranch: true,
    });
    expect(remote.branch).toBe("remote-only");
    expect(remote.ownsBranch).toBeUndefined();
    expect(git(repo, "rev-parse", "--abbrev-ref", "remote-only@{upstream}")).toBe("origin/remote-only");
    await expectCode(
      svc.createThread({ projectId: project.id, branch: "origin/remote-only", useExistingBranch: true }),
      "conflict",
      "a local branch remote-only already exists",
    );
    // Deleting never deletes a chosen branch, even with force.
    expect(await svc.deleteThread(remote.id, { force: true })).toMatchObject({ branchDeleted: false });
    expect(git(repo, "branch", "--list", "remote-only")).not.toBe("");
  });

  test("fetch: a branch pushed after the clone is found; offline answers 503 and creates nothing", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    // Someone pushes a new branch and a new main commit to origin.
    const other = join(repo, "..", "other");
    spawnSync("git", ["clone", "-q", origin, other]);
    git(other, "commit", "-q", "--allow-empty", "-m", "upstream work");
    git(other, "push", "-q", "origin", "main", "main:pushed-later");
    const upstream = git(other, "rev-parse", "HEAD");

    const { thread: t } = await svc.createThread({
      projectId: project.id,
      branch: "pushed-later",
      useExistingBranch: true,
      fetch: true,
    });
    expect(t.branch).toBe("pushed-later");
    expect(git(t.worktreePath as string, "rev-parse", "HEAD")).toBe(upstream);
    // A new branch with fetch and no base starts from the fresh origin/main.
    const { thread: n } = await svc.createThread({
      projectId: project.id,
      worktree: true,
      title: "fresh",
      fetch: true,
    });
    expect(git(n.worktreePath as string, "rev-parse", "HEAD")).toBe(upstream);
    expect(git(repo, "rev-parse", "main")).not.toBe(upstream); // the local main is untouched
    // The local main only behind origin: a new branch from it with fetch starts from origin/main.
    const { thread: behind } = await svc.createThread({
      projectId: project.id,
      worktree: true,
      title: "behind",
      baseRef: "main",
      fetch: true,
    });
    expect(git(behind.worktreePath as string, "rev-parse", "HEAD")).toBe(upstream);
    // With a commit of its own, the local main stays the base.
    git(repo, "commit", "-q", "--allow-empty", "-m", "local work");
    const own = git(repo, "rev-parse", "main");
    const { thread: ahead } = await svc.createThread({
      projectId: project.id,
      worktree: true,
      title: "ahead",
      baseRef: "main",
      fetch: true,
    });
    expect(git(ahead.worktreePath as string, "rev-parse", "HEAD")).toBe(own);

    git(repo, "remote", "set-url", "origin", join(repo, "..", "gone.git"));
    const err = await expectCode(
      svc.createThread({ projectId: project.id, worktree: true, title: "offline", fetch: true }),
      "unavailable",
      "nothing was created",
    );
    expect(err.status).toBe(503);
    expect(git(repo, "branch", "--list", "offline")).toBe("");
  });
});

describe("GET /v1/projects/:id/branches", () => {
  test("local first, recent first; checkedOutAt + threadId, upstream, remote names, default, suggestion, filter", async () => {
    const { project, thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "Work item" });
    git(repo, "branch", "zz-old");
    const res = await svc.listProjectBranches(project.id, { title: "Fix login redirect" });
    expect(res).toMatchObject({ projectId: project.id, defaultBranch: "main", currentHead: "main", truncated: false });
    expect(res.suggested).toBe("fix-login-redirect");
    const names = res.branches.map((b) => b.name);
    expect(names.slice(0, 3).sort()).toEqual(["main", "work-item", "zz-old"]);
    expect(names).toContain("origin/remote-only");
    expect(names).not.toContain("origin/HEAD");
    const byName = new Map(res.branches.map((b) => [b.name, b] as const));
    expect(byName.get("main")).toMatchObject({ isRemote: false, upstream: "origin/main", checkedOutAt: repo });
    expect(byName.get("work-item")).toMatchObject({ checkedOutAt: thread.worktreePath, threadId: thread.id });
    expect(byName.get("origin/main")).toMatchObject({
      isRemote: true,
      remote: "origin",
      localName: "main",
      hasLocal: true,
    });
    expect(byName.get("origin/remote-only")).toMatchObject({ hasLocal: false, subject: "init" });
    expect(typeof byName.get("main")?.lastCommitAt).toBe("number");

    const filtered = await svc.listProjectBranches(project.id, { q: "rmt" });
    expect(filtered.branches.map((b) => b.name)).toEqual(["origin/remote-only"]);
    const limited = await svc.listProjectBranches(project.id, { limit: 2 });
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.branches).toHaveLength(2);
    // The suggestion skips names taken locally or on a remote.
    expect((await svc.listProjectBranches(project.id, { title: "remote only" })).suggested).toBe("remote-only-2");
  });
});

describe("branch tracking inside a worktree", () => {
  test("rename keeps ownership; a pre-existing branch is not owned; detached clears the branch", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "first" });
    const wt = thread.worktreePath as string;
    git(wt, "commit", "-q", "--allow-empty", "-m", "work");
    git(wt, "branch", "-m", "first", "renamed");
    events.length = 0;
    expect(await svc.syncBranch(thread.id)).toMatchObject({ branch: "renamed", ownsBranch: true });
    expect(events.map((e) => e.type)).toEqual(["thread.updated"]);
    expect(store.getBranchRecord(thread.id)?.branch).toBe("renamed");
    expect(await svc.syncBranch(thread.id)).toMatchObject({ branch: "renamed" });
    expect(events).toHaveLength(1); // nothing changed: no event

    git(repo, "branch", "users-branch");
    git(wt, "switch", "-q", "users-branch");
    const switched = await svc.syncBranch(thread.id);
    expect(switched?.branch).toBe("users-branch");
    expect(switched?.ownsBranch).toBeUndefined();
    expect((await svc.previewDeleteThread(thread.id, { force: false })).branch).toMatchObject({
      name: "users-branch",
      reason: "not_owned",
    });

    git(wt, "switch", "-q", "--detach");
    const detached = await svc.syncBranch(thread.id);
    expect(detached?.branch).toBeUndefined();
    expect(detached?.ownsWorktree).toBe(true);

    git(wt, "switch", "-q", "renamed");
    expect(await svc.syncBranch(thread.id)).toMatchObject({ branch: "renamed", ownsBranch: true });
    // Deleting uses the current (renamed) branch.
    const res = await svc.deleteThread(thread.id, { force: true });
    expect(res).toMatchObject({ branchDeleted: true, branch: { name: "renamed", action: "delete" } });
    expect(git(repo, "branch", "--list", "users-branch")).not.toBe("");
  });

  test("checkout -b + deleting the old branch is not a rename; with reflogs off the creation commit decides", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "orig" });
    const wt = thread.worktreePath as string;
    git(wt, "checkout", "-q", "-b", "other");
    git(wt, "branch", "-D", "orig");
    expect((await svc.syncBranch(thread.id))?.ownsBranch).toBeUndefined();

    git(repo, "config", "core.logAllRefUpdates", "false");
    const { thread: t2 } = await svc.createThread({ repoPath: repo, worktree: true, title: "noreflog" });
    const wt2 = t2.worktreePath as string;
    spawnSync("rm", ["-f", join(repo, ".git", "logs", "refs", "heads", "noreflog")]);
    git(wt2, "commit", "-q", "--allow-empty", "-m", "x");
    git(wt2, "branch", "-m", "noreflog", "moved");
    expect(await svc.syncBranch(t2.id)).toMatchObject({ branch: "moved", ownsBranch: true });
  });

  test("rename-branch: git branch -m in the thread's own worktree; never the project folder", async () => {
    const { project, thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "before" });
    const renamed = await svc.renameBranch(thread.id, "after");
    expect(renamed).toMatchObject({ branch: "after", ownsBranch: true });
    expect(git(thread.worktreePath as string, "branch", "--show-current")).toBe("after");
    await expectCode(svc.renameBranch(thread.id, "main"), "conflict", "already exists");
    await expectCode(svc.renameBranch(thread.id, "bad..x"), "bad_request");
    const { thread: plain } = await svc.createThread({ projectId: project.id, worktree: false });
    await expectCode(svc.renameBranch(plain.id, "x"), "conflict");
    expect(git(repo, "branch", "--show-current")).toBe("main");
  });

  test("BranchTracker: git branch commands trigger a sync; the periodic pass reads worktree threads only", async () => {
    const synced: string[] = [];
    const { project, thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "tracked" });
    await svc.createThread({ projectId: project.id, worktree: false });
    const tracker = new BranchTracker({
      store,
      sync: async (id) => {
        synced.push(id);
      },
      intervalMs: 0,
      debounceMs: 10,
    });
    tracker.start();
    tracker.observeHook({ threadId: thread.id, toolName: "Bash", command: "ls -la" });
    tracker.observeHook({ threadId: thread.id, toolName: "Read", command: "git switch x" });
    tracker.observeHook({ threadId: thread.id, toolName: "Bash", command: "git switch -c x" });
    tracker.observeHook({ threadId: thread.id, toolName: "Bash", command: "cd a && git branch -m y" });
    await waitFor(() => synced.length > 0);
    await Bun.sleep(50);
    expect(synced).toEqual([thread.id]); // debounced to one
    synced.length = 0;
    await tracker.scan();
    expect(synced).toEqual([thread.id]);
    await tracker.stop();
  });
});

describe("move-worktree", () => {
  test("renames the folder to match the branch while nothing runs; the conversation resumes there", async () => {
    const { project, thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "old name" });
    const from = thread.worktreePath as string;
    await svc.renameBranch(thread.id, "feature/new-name");
    await expectCode(svc.moveWorktree(thread.id), "conflict", "Claude is running");
    // A sharing fork blocks it too.
    svc.sessionStarted({
      id: "s1",
      threadId: thread.id,
      transcriptPath: "",
      cwd: from,
      startedAt: 1,
      source: "startup",
    });
    const { thread: fork } = await svc.forkThread(thread.id, {});
    await tmux.killWindow(thread.id);
    await expectCode(svc.moveWorktree(thread.id), "conflict", "also works in this folder");
    await svc.deleteThread(fork.id, { force: false });

    const res = await svc.moveWorktree(thread.id);
    const to = join(repo, "..", ".ccx-worktrees", "app", "feature-new-name");
    expect(res).toMatchObject({ from, to, moved: true, thread: { worktreePath: to, cwd: to, ownsWorktree: true } });
    expect(existsSync(from)).toBe(false);
    expect(git(to, "branch", "--show-current")).toBe("feature/new-name");
    expect(git(repo, "worktree", "list")).toContain(to);
    expect(store.getBranchRecord(thread.id)?.branch).toBe("feature/new-name");
    expect(await svc.moveWorktree(thread.id)).toMatchObject({ moved: false });

    // Opening resumes the same conversation (by id) from the new folder.
    await svc.openThread(thread.id);
    const screen = async () => (await tmux.capture(thread.id, { scrollback: 50 })).replace(/\n/g, "");
    await waitFor(async () => ((await screen()).includes("fake-claude cwd:") ? true : undefined));
    expect(await screen()).toContain(`fake-claude cwd: ${to}`);
    expect(await screen()).toContain("--resume s1");

    await tmux.killWindow(thread.id);
    await expectCode(svc.moveWorktree(thread.id, "Bad/Name"), "bad_request");
    mkdirSync(join(repo, "..", ".ccx-worktrees", "app", "taken"));
    await expectCode(svc.moveWorktree(thread.id, "taken"), "conflict", "already exists");
    const { thread: plain } = await svc.createThread({ projectId: project.id, worktree: false });
    await tmux.killWindow(plain.id);
    await expectCode(svc.moveWorktree(plain.id, "x"), "conflict", "project folder");
  });
});
