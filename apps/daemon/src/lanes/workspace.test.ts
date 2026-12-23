/**
 * ADR 0003 end to end below the HTTP layer: workspace detection, workspace threads (claude at the workspace root,
 * no ccx worktree), observed lanes (scan, attribution, conflict warning, removal), lane shells, and recovery /
 * monitor ignoring lane and user windows. Real git in temp dirs, real tmux on a private socket, fake claude.
 * The synthetic workspace is `acme/` with child repos `api/` and `web/`.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lane } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { createHookIngestService } from "../hooks";
import { createIdProvider } from "../ids";
import { createRecovery } from "../recovery";
import { createStore, type SqliteStore } from "../store";
import { fakeClaudeBin, tempDir } from "../testing";
import { DaemonThreadService } from "../threads";
import { PaneMonitor } from "../threads/monitor";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { laneId, listChildRepos } from "./scan";
import { LaneTracker } from "./tracker";

setDefaultTimeout(30_000);

const SESSION = "ccx";
const socket = privateSocket("lanes");
const tmux = createTmuxServer({ socket, sessionName: SESSION, submitDelayMs: 30 });
const wm = createWorktreeManager();
const home = tempDir("lanes-home-");

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let clock: ManualClock;
let svc: DaemonThreadService;
let lanes: LaneTracker;
let acme: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function childRepo(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), name);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** acme/{api,web} plus shared config that is not a repo. */
function workspace(): string {
  const root = join(realpathSync(tempDir("ws-")), "acme");
  mkdirSync(root);
  childRepo(root, "api");
  childRepo(root, "web");
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared", "config.json"), "{}");
  return root;
}

async function expectCode(p: Promise<unknown>, code: CcxError["code"]): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
}

const paneCwd = (window: string) =>
  tmuxRaw(socket, "display-message", "-p", "-t", `=${SESSION}:=${window}`, "#{pane_current_path}");
const laneEvents = (type: string) => events.filter((e) => e.type === type);

beforeEach(() => {
  clock = new ManualClock(1_700_000_000_000);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  bus.subscribe((e) => events.push(e));
  lanes = new LaneTracker({ store, git: wm, bus, clock, tmux, intervalMs: 0, debounceMs: 10, shell: "/bin/sh" });
  svc = new DaemonThreadService({
    store,
    tmux,
    worktrees: wm,
    bus,
    ids: createIdProvider(),
    clock,
    launch: { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home },
    trustProbe: false,
    lanes: () => lanes.list(),
  });
  acme = workspace();
});

afterAll(() => killTestServer(socket));

describe("workspace projects", () => {
  test("a non-git folder with child repos is a workspace; a linked worktree child is not a child repo", async () => {
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/x", join(acme, "api-x"));
    expect(listChildRepos(acme)).toEqual([join(acme, "api"), join(acme, "web")]);
    const { project, created } = await svc.createProject({ repoPath: acme });
    expect(created).toBe(true);
    expect(project).toMatchObject({ name: "acme", repoPath: acme, kind: "workspace" });
    // A child repo itself is still a plain repo project.
    expect((await svc.createProject({ repoPath: join(acme, "web") })).project.kind).toBe("repo");
    // So is a folder with no repos at all.
    expect((await svc.createProject({ repoPath: join(acme, "shared") })).project.kind).toBe("workspace");
  });

  test("a workspace thread runs claude at the root with no ccx worktree or branch; fork shares it; delete touches nothing", async () => {
    const { thread } = await svc.createThread({ repoPath: acme, title: "login across api + web" });
    expect(thread.cwd).toBe(acme);
    expect(thread.worktreePath).toBeUndefined();
    expect(thread.branch).toBeUndefined();
    await waitUntil(() => paneCwd(thread.tmuxWindow) === acme);
    expect(git(join(acme, "api"), "worktree", "list")).not.toContain("ccx/");
    expect(git(join(acme, "api"), "branch", "--list")).toBe("* main");

    await expectCode(svc.createThread({ repoPath: acme, worktree: true }), "bad_request");
    await expectCode(svc.createThread({ repoPath: acme, branch: "x" }), "bad_request");

    store.updateThread(thread.id, { activeSessionId: "s1" });
    await expectCode(svc.forkThread(thread.id, { worktree: true }), "bad_request");
    const { thread: fork } = await svc.forkThread(thread.id, { title: "try another way" });
    expect(fork).toMatchObject({ cwd: acme, kind: "fork", parentThreadId: thread.id });
    expect(fork.worktreePath).toBeUndefined();

    // The session made a lane; deleting the thread must leave it exactly as it is.
    const lanePath = join(acme, ".worktrees", "api-login");
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/login", lanePath);
    writeFileSync(join(lanePath, "wip.txt"), "unsaved work");
    const res = await svc.deleteThread(thread.id, { force: true });
    expect(res).toMatchObject({
      threadId: thread.id,
      windowKilled: true,
      worktreeRemoved: false,
      branchDeleted: false,
    });
    expect(res.worktree).toBeUndefined(); // a workspace thread has no folder of its own
    expect(res.branch).toBeUndefined();
    expect(git(join(acme, "api"), "worktree", "list")).toContain(lanePath);
    expect(git(lanePath, "status", "--porcelain")).toContain("wip.txt");
    await svc.deleteThread(fork.id, { force: true });
  });
});

describe("lanes (observed)", () => {
  test("scan, attribution by the `worktree` command, by hook cwd, removal, snapshot", async () => {
    const { project } = await svc.createProject({ repoPath: acme });
    const { thread: a } = await svc.createThread({ projectId: project.id, title: "a" });
    const { thread: b } = await svc.createThread({ projectId: project.id, title: "b" });
    const hooks = createHookIngestService({
      store,
      bus,
      threads: svc,
      clock,
      ids: createIdProvider(),
      exportsDir: tempDir("lanes-exports-"),
      rateLimit: false,
      lanes,
    });
    const post = (threadId: string, command: string, cwd = acme) =>
      hooks.ingest({
        hookEvent: "PostToolUse",
        threadId,
        payload: { session_id: `s-${threadId}`, cwd, tool_name: "Bash", tool_input: { command } },
      });

    // Thread a's session creates a lane in api/: the PostToolUse hook triggers a scan, the lane is a's.
    const apiLane = join(acme, ".worktrees", "api-login");
    const cmd = `git -C api worktree add -b feat/login ${apiLane}`;
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/login", apiLane);
    await post(a.id, cmd);
    const first = await waitUntil(() => lanes.get(laneId(apiLane)));
    expect(first).toMatchObject({
      id: laneId(apiLane),
      projectId: project.id,
      threadId: a.id,
      repo: join(acme, "api"),
      branch: "feat/login",
      base: "main",
      worktreePath: apiLane,
      head: git(apiLane, "rev-parse", "HEAD"),
      dirty: false,
    });
    expect(laneEvents("lane.updated").map((e) => (e.payload as { lane: Lane }).lane.id)).toEqual([laneId(apiLane)]);

    // A lane made outside any hook (by hand, later) is unattributed until a thread's session works inside it.
    clock.advance(16_000);
    const webLane = join(acme, "web-hotfix");
    git(join(acme, "web"), "worktree", "add", "-q", "--detach", webLane);
    await lanes.scan();
    expect(lanes.get(laneId(webLane))).toMatchObject({ branch: "HEAD", worktreePath: webLane });
    expect(lanes.get(laneId(webLane))?.threadId).toBeUndefined();
    await post(b.id, "ls", webLane);
    expect(lanes.get(laneId(webLane))?.threadId).toBe(b.id);

    // Dirty state is picked up by the next scan; snapshots carry the lanes.
    writeFileSync(join(apiLane, "wip.txt"), "x");
    await lanes.scan();
    expect(lanes.get(laneId(apiLane))?.dirty).toBe(true);
    expect(svc.snapshot().lanes?.map((l) => l.id)).toEqual([laneId(apiLane), laneId(webLane)]);
    expect(lanes.list({ threadId: b.id }).map((l) => l.id)).toEqual([laneId(webLane)]);

    // Attribution survives a daemon restart (stored), and a deleted thread's lanes become unattributed.
    const fresh = new LaneTracker({ store, git: wm, bus, clock, intervalMs: 0 });
    await fresh.scan();
    expect(fresh.get(laneId(apiLane))?.threadId).toBe(a.id);
    fresh.start();
    await svc.deleteThread(b.id, { force: true });
    expect(fresh.get(laneId(webLane))?.threadId).toBeUndefined();
    await fresh.stop();

    // The session removes its lane: lane.removed; ccx itself never removed anything.
    git(join(acme, "web"), "worktree", "remove", "--force", webLane);
    await lanes.scan();
    expect(lanes.get(laneId(webLane))).toBeUndefined();
    expect(laneEvents("lane.removed").map((e) => e.payload)).toEqual([
      { laneId: laneId(webLane), projectId: project.id },
    ]);
    await svc.deleteThread(a.id, { force: true });
  });

  test('QA P2: child repos are counted apart from lanes ("3 repos · 1 lane")', async () => {
    childRepo(acme, "docs");
    const { project } = await svc.createProject({ repoPath: acme });
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "lane-x", join(acme, ".worktrees", "api-x"));
    const withRepos = new DaemonThreadService({
      store,
      tmux,
      worktrees: wm,
      bus,
      ids: createIdProvider(),
      clock,
      launch: { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home },
      trustProbe: false,
      lanes: () => lanes.list(),
      childRepos: (id) => lanes.childRepos(id),
    });
    events.length = 0;
    await lanes.scan();
    const snap = withRepos.snapshot();
    expect(snap.projects.find((p) => p.id === project.id)).toMatchObject({
      childRepoCount: 3,
      childRepos: [join(acme, "api"), join(acme, "docs"), join(acme, "web")],
    });
    expect(snap.lanes?.filter((l) => l.projectId === project.id)).toHaveLength(1);
    const updated = events.filter((e) => e.type === "project.updated");
    expect(updated.map((e) => (e.payload as { project: { childRepoCount?: number } }).project.childRepoCount)).toEqual([
      3,
    ]);
    // Unchanged on the next scan: no event.
    await lanes.scan();
    expect(events.filter((e) => e.type === "project.updated")).toHaveLength(1);
  });

  test("two live threads touching one lane → one lane.conflict warning", async () => {
    const { project } = await svc.createProject({ repoPath: acme });
    const { thread: a } = await svc.createThread({ projectId: project.id, title: "a" });
    const { thread: b } = await svc.createThread({ projectId: project.id, title: "b" });
    const lanePath = join(acme, ".worktrees", "web-nav");
    git(join(acme, "web"), "worktree", "add", "-q", "-b", "feat/nav", lanePath);
    lanes.observeHook({
      threadId: a.id,
      projectId: project.id,
      event: "PreToolUse",
      toolName: "Bash",
      command: "git worktree add …",
    });
    await lanes.scan();
    expect(lanes.get(laneId(lanePath))?.threadId).toBe(a.id);
    expect(laneEvents("lane.conflict")).toEqual([]);

    lanes.observeHook({ threadId: b.id, projectId: project.id, event: "PostToolUse", cwd: join(lanePath, "src") });
    lanes.observeHook({
      threadId: b.id,
      projectId: project.id,
      event: "PostToolUse",
      toolName: "Bash",
      command: `cd ${lanePath} && make`,
    });
    const conflicts = laneEvents("lane.conflict");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.payload).toMatchObject({ lane: { id: laneId(lanePath) }, threadIds: [a.id, b.id] });

    // A thread that is no longer live does not count.
    const { thread: c } = await svc.createThread({ projectId: project.id, title: "c" });
    store.updateThread(c.id, { status: "exited" });
    lanes.observeHook({ threadId: c.id, projectId: project.id, event: "Stop", cwd: lanePath });
    expect(laneEvents("lane.conflict")).toHaveLength(1);
    for (const t of [a, b, c]) await svc.deleteThread(t.id, { force: true });
  });

  test("lane shell: a shell window (not claude) in the lane, ignored by recovery and the pane monitor", async () => {
    const { project } = await svc.createProject({ repoPath: acme });
    const { thread } = await svc.createThread({ projectId: project.id, title: "t" });
    const lanePath = join(acme, ".worktrees", "api-shell");
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/shell", lanePath);
    const id = laneId(lanePath);

    expect((await lanes.openShell(id)).created).toBe(true); // unknown lane → scans first
    await waitUntil(() => paneCwd(id) === lanePath);
    const win = (await tmux.listWindows()).find((w) => w.name === id);
    expect(win).toMatchObject({ managed: true, ccxKind: "lane" });
    expect(tmuxRaw(socket, "display-message", "-p", "-t", `=${SESSION}:=${id}`, "#{pane_start_command}")).not.toContain(
      "claude",
    );
    expect((await lanes.openShell(id)).created).toBe(false);
    // `exit` in the shell: the next open restarts it in place.
    tmuxRaw(socket, "respawn-pane", "-k", "-t", `=${SESSION}:=${id}`, "true");
    await waitUntil(async () => (await tmux.listWindows()).find((w) => w.name === id)?.paneDead);
    expect((await lanes.openShell(id)).created).toBe(false);
    await waitUntil(async () => (await tmux.listWindows()).find((w) => w.name === id)?.paneDead === false);
    await expectCode(lanes.openShell("lane_ffffffffffffffff"), "not_found");
    await expectCode(lanes.openShell("thr_x"), "bad_request");

    // Recovery never reports, matches or kills it; the monitor never maps it to a thread.
    const report = await createRecovery({ store, tmux, threads: svc, bus, clock, staggerMs: 1 }).reconcile();
    expect(report.orphanWindows).not.toContain(id);
    expect(await tmux.hasWindow(id)).toBe(true);
    const monitor = new PaneMonitor({ store, tmux, threads: svc, bus, intervalMs: 0 });
    await monitor.check();
    expect(store.getThread(thread.id)?.status).toBe("idle");
    // Thread delete never kills lane shells either.
    await svc.deleteThread(thread.id, { force: true });
    expect(await tmux.hasWindow(id)).toBe(true);
    tmuxRaw(socket, "kill-window", "-t", `=${SESSION}:=${id}`);
  });

  test("project delete drops its lanes (lane.removed) and closes their shells; worktrees stay", async () => {
    lanes.start();
    const { project } = await svc.createProject({ repoPath: acme });
    await svc.createThread({ projectId: project.id, title: "t" });
    const lanePath = join(acme, ".worktrees", "api-gone");
    git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/gone", lanePath);
    const id = laneId(lanePath);
    await lanes.openShell(id);
    expect(await tmux.hasWindow(id)).toBe(true);
    await svc.deleteProject(project.id, { force: true });
    await waitUntil(async () => !(await tmux.hasWindow(id)));
    expect(lanes.list({ projectId: project.id })).toEqual([]);
    expect(laneEvents("lane.removed").map((e) => e.payload)).toContainEqual({ laneId: id, projectId: project.id });
    expect(existsSync(lanePath)).toBe(true);
    await lanes.stop();
  });
});
