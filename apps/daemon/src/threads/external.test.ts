/**
 * Worktrees made outside ccx and workspaces with symlinked child repos (docs/api-changes-2026-12.md "Branches" →
 * "Worktrees made outside ccx", "Workspaces"): project matching through the git common dir, opening a thread in an
 * existing worktree, the worktree list, the folder-access gate on symlink targets, and removing a workspace thread's
 * lanes on delete. Real git in temp dirs, real tmux on a private socket, the fake claude.
 */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lane, ProjectWorktree } from "@ccx/protocol";
import { setFolderGate } from "../access";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { checkoutOf, clearCheckoutCache } from "../git/common-dir";
import { projectForCwd } from "../hooks/unmanaged";
import { createIdProvider } from "../ids";
import { childLinkTargets, listChildRepos, scanWorkspace } from "../lanes/scan";
import { createStore, type SqliteStore } from "../store";
import { fakeClaudeBin, tempDir } from "../testing";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket } from "../tmux/testkit";
import type { LaunchContext } from "./launch";
import { DaemonThreadService, type ThreadServiceDeps } from "./service";
import { WorktreeTracker } from "./worktree-tracker";

setDefaultTimeout(30_000);

const socket = privateSocket("ext");
const tmux = createTmuxServer({ socket, sessionName: "ccxext", submitDelayMs: 30 });
const wm = createWorktreeManager();
const ctx: LaunchContext = { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home: tempDir("ext-home-") };

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let root: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function newRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hi");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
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

async function expectCode(p: Promise<unknown>, code: CcxError["code"]): Promise<CcxError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
  return err as CcxError;
}

beforeEach(() => {
  store = createStore({ path: ":memory:", clock: systemClock });
  bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  root = realpathSync(tempDir("ext-"));
  repo = newRepo(join(root, "Repo"));
  clearCheckoutCache();
});

afterEach(() => setFolderGate(undefined));
afterAll(() => killTestServer(socket));

describe("worktrees made outside ccx (repo projects)", () => {
  test("a sibling worktree belongs to the repo: matching, registration, opening a thread there", async () => {
    git(repo, "worktree", "add", "-q", "-b", "feature", join(root, "Repo-feature"));
    const sibling = join(root, "Repo-feature");
    expect(checkoutOf(join(sibling))).toEqual({ top: sibling, main: repo, linked: true });
    expect(checkoutOf(repo)).toEqual({ top: repo, main: repo, linked: false });
    expect(checkoutOf(root)).toBeUndefined();

    const svc = makeService();
    const { project } = await svc.createProject({ repoPath: repo });
    // An outside session in the sibling worktree (not inside the repo folder) is the repo's.
    mkdirSync(join(sibling, "src"));
    expect(projectForCwd(store, join(sibling, "src"))?.id).toBe(project.id);
    // Choosing the worktree folder as a project registers (finds) the repository's project.
    expect(await svc.createProject({ repoPath: sibling })).toMatchObject({
      created: false,
      project: { id: project.id },
    });

    const branches = await svc.listProjectBranches(project.id, {});
    expect(branches.branches.find((b) => b.name === "feature")).toMatchObject({
      checkedOutAt: sibling,
      external: true,
    });
    expect(branches.branches.find((b) => b.name === "main")?.external).toBeUndefined();

    const { thread } = await svc.createThread({ projectId: project.id, worktreePath: sibling, title: "in sibling" });
    expect(thread).toMatchObject({ cwd: sibling, worktreePath: sibling, branch: "feature" });
    expect(thread.ownsWorktree).toBeUndefined();
    expect(thread.ownsBranch).toBeUndefined();
    await expectCode(svc.createThread({ projectId: project.id, worktreePath: join(root, "nope") }), "not_found");
    await expectCode(svc.createThread({ projectId: project.id, worktreePath: root }), "bad_request");
    await expectCode(svc.createThread({ projectId: project.id, worktreePath: sibling, branch: "x" }), "bad_request");
    // Deleting never removes it, even with force.
    expect(await svc.deleteThread(thread.id, { force: true })).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
      worktree: { reason: "not_owned", owned: false },
    });
    expect(existsSync(sibling)).toBe(true);
  });

  test("WorktreeTracker lists ccx-made and external worktrees and publishes only changes", async () => {
    const svc = makeService();
    const { project, thread } = await svc.createThread({ repoPath: repo, worktree: true, title: "ccx made" });
    git(repo, "worktree", "add", "-q", "-b", "manual", join(root, "manual"));
    const tracker = new WorktreeTracker({ store, git: wm, bus, intervalMs: 0, debounceMs: 10 });
    events.length = 0;
    const list = await tracker.refresh(project.id);
    const byPath = new Map(list.map((w) => [w.path, w] as const));
    expect(byPath.get(thread.worktreePath as string)).toMatchObject({
      branch: "ccx-made",
      ownedByCcx: true,
      threadIds: [thread.id],
      dirty: false,
    });
    expect(byPath.get(join(root, "manual"))).toMatchObject({ branch: "manual", ownedByCcx: false, threadIds: [] });
    expect(list.some((w) => w.path === repo)).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["project.worktrees"]);
    await tracker.refresh(project.id);
    expect(events).toHaveLength(1);
    writeFileSync(join(root, "manual", "x.txt"), "x");
    const after = await tracker.refresh(project.id);
    expect(after.find((w) => w.path === join(root, "manual"))?.dirty).toBe(true);
    expect(events).toHaveLength(2);
    expect(tracker.list(project.id)).toEqual(after);
    // Wired as the snapshot source.
    const withTracker = makeService({ projectWorktrees: tracker });
    expect((withTracker.snapshot().worktrees as ProjectWorktree[]).length).toBe(2);
    expect((await withTracker.listProjectWorktrees(project.id)).worktrees).toHaveLength(2);
    await tracker.stop();
  });
});

describe("workspaces with symlinked child repos", () => {
  function workspace(): { ws: string; target: string; child: string } {
    // ~/acme-ws-like: a plain folder whose child repo is a symlink to where it really lives.
    const elsewhere = join(root, "Desktop", "test");
    const target = newRepo(join(elsewhere, "auth-api"));
    const ws = join(root, "ws");
    mkdirSync(ws);
    writeFileSync(join(ws, "CLAUDE.md"), "x");
    symlinkSync(target, join(ws, "auth-api"));
    return { ws, target, child: join(ws, "auth-api") };
  }

  test("sessions in the child (by its realpath) and in its lanes anywhere belong to the workspace", async () => {
    const { ws, target } = workspace();
    const svc = makeService();
    const { project } = await svc.createProject({ repoPath: ws });
    expect(project.kind).toBe("workspace");
    expect(projectForCwd(store, join(target))?.id).toBe(project.id);
    git(target, "worktree", "add", "-q", "-b", "fix/12-x", join(ws, ".worktrees", "auth-api-12"));
    git(target, "worktree", "add", "-q", "-b", "fix/13-y", join(root, "far", "auth-api-13"));
    expect(projectForCwd(store, join(ws, ".worktrees", "auth-api-12"))?.id).toBe(project.id);
    expect(projectForCwd(store, join(root, "far", "auth-api-13"))?.id).toBe(project.id);
    // Lanes are listed wherever they live.
    const lanes = await scanWorkspace(project.id, ws, wm);
    expect(lanes.map((l) => l.branch).sort()).toEqual(["fix/12-x", "fix/13-y"]);
  });

  test("folder access: a symlinked child in a protected folder is not followed until it is accessible", () => {
    const { ws, target } = workspace();
    expect(childLinkTargets(ws)).toEqual([target]);
    const denied = join(root, "Desktop");
    setFolderGate({ mayTouch: (p) => !p.startsWith(denied), require: async () => {} });
    expect(listChildRepos(ws)).toEqual([]);
    expect(childLinkTargets(ws)).toEqual([target]); // still known, so it can be probed
    setFolderGate(undefined);
    expect(listChildRepos(ws)).toEqual([join(ws, "auth-api")]);
  });

  test("delete: the thread's lanes are listed, kept by default, removed (and their branches) only when picked", async () => {
    const { ws, target } = workspace();
    let lanes: Lane[] = [];
    const svc = makeService({ lanes: () => lanes });
    const { project, thread } = await svc.createThread({ repoPath: ws, title: "issue" });
    git(target, "worktree", "add", "-q", "-b", "fix/1-a", join(ws, ".worktrees", "auth-api-1"));
    git(target, "worktree", "add", "-q", "-b", "fix/2-b", join(ws, ".worktrees", "auth-api-2"));
    const lane1 = join(ws, ".worktrees", "auth-api-1");
    const lane2 = join(ws, ".worktrees", "auth-api-2");
    git(lane1, "commit", "-q", "--allow-empty", "-m", "work");
    writeFileSync(join(lane2, "wip.txt"), "x");
    lanes = (await scanWorkspace(project.id, ws, wm)).map((l) => ({ ...l, threadId: thread.id }));
    const [l1, l2] = [lanes.find((l) => l.branch === "fix/1-a"), lanes.find((l) => l.branch === "fix/2-b")] as Lane[];

    const preview = await svc.previewDeleteThread(thread.id, { force: false });
    expect(preview.requiresForce).toBe(false);
    expect(preview.lanes?.find((l) => l.laneId === l1?.id)).toMatchObject({
      action: "keep",
      branchAction: "keep",
      defaultChecked: false,
      dirtyFiles: 0,
      aheadBy: 1,
      merged: false,
      pushed: false,
      branch: "fix/1-a",
    });
    expect(preview.lanes?.find((l) => l.laneId === l2?.id)?.dirtyFiles).toBe(1);
    await expectCode(
      svc.deleteThread(thread.id, { force: false, removeLanes: ["lane_0000000000000000"] }),
      "bad_request",
    );
    await expectCode(svc.deleteThread(thread.id, { force: false, removeLanes: [l2?.id as string] }), "worktree_dirty");
    await expectCode(
      svc.deleteThread(thread.id, { force: false, deleteLaneBranches: [l1?.id as string] }),
      "bad_request",
    );
    expect(store.getThread(thread.id)).toBeDefined();

    const res = await svc.deleteThread(thread.id, {
      force: false,
      removeLanes: [l1?.id as string],
      deleteLaneBranches: [l1?.id as string],
    });
    expect(res.lanes?.find((l) => l.laneId === l1?.id)).toMatchObject({ action: "remove", branchAction: "delete" });
    expect(res.lanes?.find((l) => l.laneId === l2?.id)).toMatchObject({ action: "keep" });
    expect(existsSync(lane1)).toBe(false);
    expect(git(target, "branch", "--list", "fix/1-a")).toBe("");
    expect(existsSync(join(lane2, "wip.txt"))).toBe(true);
    expect(existsSync(join(target, "README.md"))).toBe(true); // the child repo's main checkout is never touched
  });
});
