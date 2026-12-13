/**
 * DaemonThreadService + recovery against a real SQLite store (:memory:), real git (temp repos) and
 * real tmux on the private test socket, with the fake claude script. Never the default tmux server.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { createHookIngest } from "../hooks";
import { createIdProvider } from "../ids";
import type { TmuxAdapter } from "../interfaces";
import { createRecovery } from "../recovery";
import { createStore, type SqliteStore } from "../store";
import { makeAgent } from "../store/fixtures";
import { fakeClaudeBin, tempDir, testTmuxSocket } from "../testing";
import { createTmux } from "../tmux";
import { DaemonThreadService } from "./service";

setDefaultTimeout(30_000);

const SESSION = "ccxsvc";
const socket = testTmuxSocket();
const tmux = createTmux({ socket, sessionName: SESSION, submitDelayMs: 30 });
const wm = createWorktreeManager();
const home = tempDir("svc-home-");

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let svc: DaemonThreadService;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function newRepo(name: string): string {
  const dir = join(realpathSync(tempDir("svc-")), name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hi");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function makeService(t: TmuxAdapter = tmux): DaemonThreadService {
  return new DaemonThreadService({
    store,
    tmux: t,
    worktrees: wm,
    bus,
    ids: createIdProvider(),
    clock: systemClock,
    launch: { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home },
  });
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

/** Pane text with tmux's soft line wraps removed (long temp paths wrap at the pane width). */
const screen = async (id: string) => (await tmux.capture(id, { scrollback: 50 })).replace(/\n/g, "");
const until = (id: string, text: string) => waitFor(async () => ((await screen(id)).includes(text) ? true : undefined));

async function expectCode(p: Promise<unknown> | (() => unknown), code: CcxError["code"]): Promise<void> {
  const err = await (typeof p === "function" ? Promise.resolve().then(p) : p).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
}

beforeEach(() => {
  store = createStore({ path: ":memory:", clock: systemClock });
  bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = makeService();
  repo = newRepo("app");
});

afterAll(() => {
  spawnSync("tmux", ["-L", socket, "kill-session", "-t", `=${SESSION}`], { stdio: "ignore" });
});

describe("projects", () => {
  test("createProject is idempotent by canonical repo path and validates the repo", async () => {
    const a = await svc.createProject({ repoPath: repo, name: "App" });
    expect(a).toMatchObject({ created: true, project: { name: "App", repoPath: repo, pinned: false } });
    expect((await svc.createProject({ repoPath: `${repo}/` })).created).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["project.created"]);
    await expectCode(svc.createProject({ repoPath: "relative" }), "bad_request");
    await expectCode(svc.createProject({ repoPath: join(repo, "nope") }), "not_found");
    const plain = realpathSync(tempDir("plain-"));
    await expectCode(svc.createProject({ repoPath: plain }), "bad_request");
  });
});

describe("createThread", () => {
  test("worktree + branch + tmux window running claude with the ccx env and the initial prompt", async () => {
    const { project, thread } = await svc.createThread({
      repoPath: repo,
      title: "Fix the cart!",
      prompt: "hello there",
    });
    expect(thread).toMatchObject({ projectId: project.id, title: "Fix the cart!", kind: "task", status: "idle" });
    expect(thread.tmuxWindow).toBe(thread.id);
    expect(thread.branch).toMatch(/^ccx\/fix-the-cart-[0-9a-z]{6}$/);
    expect(thread.worktreePath).toBe(join(repo, "..", ".ccx-worktrees", "app", thread.branch.slice(4)));
    expect(existsSync(join(thread.worktreePath, "README.md"))).toBe(true);
    expect(store.getThread(thread.id)).toEqual(thread);
    await until(thread.id, "fake-claude args: hello there");
    const out = await screen(thread.id);
    expect(out).toContain(`fake-claude thread: ${thread.id} daemon: http://127.0.0.1:1`);
    expect(out).toContain(`fake-claude cwd: ${thread.worktreePath}`);
    expect(events.map((e) => e.type)).toEqual(["project.created", "thread.created"]);
  });

  test("worktree: false runs in the repo on its current branch; projectId must exist", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const { thread } = await svc.createThread({ projectId: project.id, worktree: false, kind: "issue" });
    expect(thread).toMatchObject({ worktreePath: repo, branch: "main", kind: "issue", title: "New thread" });
    await expectCode(svc.createThread({ projectId: "prj_missing" }), "not_found");
    await expectCode(svc.createThread({ projectId: project.id, worktree: false, branch: "x" }), "bad_request");
  });

  test("a failed launch rolls back the row, the worktree and the branch", async () => {
    const broken: TmuxAdapter = Object.create(tmux, {
      newWindow: { value: async () => Promise.reject(new CcxError("internal", "tmux exploded")) },
    });
    const bad = makeService(broken);
    await expectCode(bad.createThread({ repoPath: repo, title: "doomed" }), "internal");
    expect(store.listThreads()).toEqual([]);
    expect(git(repo, "branch", "--list", "ccx/*")).toBe("");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(["project.created"]);
  });
});

describe("fork, prompt, status, updates", () => {
  test("fork needs a session; resumes it with --fork-session in a shared or own worktree", async () => {
    const { thread: parent } = await svc.createThread({ repoPath: repo, title: "parent" });
    await expectCode(svc.forkThread(parent.id, {}), "conflict");

    const ingest = createHookIngest({ threads: svc, clock: systemClock });
    await ingest.ingest({
      hookEvent: "SessionStart",
      threadId: parent.id,
      payload: { session_id: "sess-1", source: "startup", cwd: parent.worktreePath, transcript_path: "/t.jsonl" },
    });
    expect(store.getThread(parent.id)).toMatchObject({ activeSessionId: "sess-1", sessionIds: ["sess-1"] });

    const { thread: shared } = await svc.forkThread(parent.id, { title: "try redis", prompt: "go" });
    expect(shared).toMatchObject({
      kind: "fork",
      parentThreadId: parent.id,
      worktreePath: parent.worktreePath,
      branch: parent.branch,
      title: "try redis",
    });
    await until(shared.id, "fake-claude args: --resume sess-1 --fork-session go");

    const { thread: own } = await svc.forkThread(parent.id, { worktree: true });
    expect(own.title).toBe("parent (fork)");
    expect(own.worktreePath).not.toBe(parent.worktreePath);
    expect(git(repo, "rev-parse", own.branch)).toBe(git(repo, "rev-parse", parent.branch));
    await until(own.id, `fake-claude cwd: ${own.worktreePath}`);
    await expectCode(svc.forkThread("thr_missing", {}), "not_found");
  });

  test("sendPrompt pastes into the running claude", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    await until(thread.id, "fake-claude cwd:");
    await svc.sendPrompt(thread.id, { text: "run the tests" });
    await until(thread.id, "fake-claude got: run the tests");
    await expectCode(svc.sendPrompt("thr_missing", { text: "x" }), "not_found");
  });

  test("hook status mapping publishes thread.status once per change", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    const ingest = createHookIngest({ threads: svc, clock: systemClock });
    events.length = 0;
    for (const hookEvent of ["UserPromptSubmit", "UserPromptSubmit", "Notification", "Stop", "PreToolUse"] as const) {
      await ingest.ingest({ hookEvent, threadId: thread.id, payload: {} });
    }
    expect(
      events.map((e) => (e.type === "thread.status" ? `${e.payload.previousStatus}>${e.payload.status}` : e.type)),
    ).toEqual(["idle>working", "working>needs_input", "needs_input>idle"]);
    await expectCode(ingest.ingest({ hookEvent: "Stop", threadId: "thr_missing", payload: {} }), "not_found");
  });

  test("updateThread renames and sets/clears the status note (single line)", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    events.length = 0;
    const t1 = svc.updateThread(thread.id, { title: " Fix\ncart ", statusNote: "running e2e" });
    expect(t1).toMatchObject({ title: "Fix cart", statusNote: "running e2e" });
    const t2 = svc.setStatusNote(thread.id, null);
    expect("statusNote" in t2).toBe(false);
    expect(svc.renameThread(thread.id, "Renamed").title).toBe("Renamed");
    expect(events.map((e) => e.type)).toEqual(["thread.updated", "thread.updated", "thread.updated"]);
    await expectCode(() => svc.updateThread(thread.id, {}), "bad_request");
    await expectCode(() => svc.updateThread(thread.id, { title: "  " }), "bad_request");
    await expectCode(() => svc.updateThread("thr_missing", { title: "x" }), "not_found");
  });

  test("a re-announced session keeps its start time", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    const base = { threadId: thread.id, transcriptPath: "/a.jsonl", cwd: "/w" };
    svc.sessionStarted({ ...base, id: "s1", startedAt: 100, source: "startup" });
    svc.sessionStarted({ ...base, id: "s2", startedAt: 200, source: "clear" });
    svc.sessionStarted({ ...base, id: "s1", startedAt: 300, source: "resume", transcriptPath: "" });
    expect(store.getSession("s1")).toMatchObject({ startedAt: 100, transcriptPath: "/a.jsonl" });
    expect(store.getThread(thread.id)).toMatchObject({ sessionIds: ["s1", "s2"], activeSessionId: "s1" });
  });
});

describe("deleteThread", () => {
  test("merged branch: window, worktree and branch go; children become top-level", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const { thread: child } = await svc.forkThread(thread.id, { worktree: true });
    events.length = 0;
    const res = await svc.deleteThread(thread.id, { force: false });
    expect(res).toEqual({ threadId: thread.id, windowKilled: true, worktreeRemoved: true, branchDeleted: true });
    expect(existsSync(thread.worktreePath)).toBe(false);
    expect(git(repo, "branch", "--list", thread.branch)).toBe("");
    expect(await tmux.hasWindow(thread.id)).toBe(false);
    expect(store.getThread(child.id)?.parentThreadId).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(["thread.deleted", "thread.updated"]);
    await expectCode(svc.deleteThread(thread.id, { force: false }), "not_found");
  });

  test("unmerged commits or a dirty worktree need force; nothing changes without it", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    writeFileSync(join(thread.worktreePath, "wip.txt"), "x");
    await expectCode(svc.deleteThread(thread.id, { force: false }), "branch_unmerged");
    git(thread.worktreePath, "add", ".");
    git(thread.worktreePath, "commit", "-q", "-m", "wip");
    await expectCode(svc.deleteThread(thread.id, { force: false }), "branch_unmerged");
    expect(store.getThread(thread.id)).toBeDefined();
    expect(await tmux.hasWindow(thread.id)).toBe(true);
    expect(existsSync(thread.worktreePath)).toBe(true);

    const res = await svc.deleteThread(thread.id, { force: true });
    expect(res).toMatchObject({ windowKilled: true, worktreeRemoved: true, branchDeleted: true });
    expect(git(repo, "branch", "--list", thread.branch)).toBe("");
  });

  test("a worktree shared with a fork is kept until its last thread goes", async () => {
    const { thread: parent } = await svc.createThread({ repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: parent.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const { thread: fork } = await svc.forkThread(parent.id, {});
    writeFileSync(join(parent.worktreePath, "wip.txt"), "x"); // dirty, but not ours to judge yet
    expect(await svc.deleteThread(parent.id, { force: false })).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
    });
    expect(existsSync(fork.worktreePath)).toBe(true);
    await expectCode(svc.deleteThread(fork.id, { force: false }), "branch_unmerged");
    expect(await svc.deleteThread(fork.id, { force: true })).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: true,
    });
  });

  test("a thread running in the repo itself never removes the repo or its branch", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, worktree: false });
    writeFileSync(join(repo, "dirty.txt"), "x");
    expect(await svc.deleteThread(thread.id, { force: false })).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
    });
    expect(existsSync(repo)).toBe(true);
    expect(git(repo, "branch", "--show-current")).toBe("main");
  });
});

describe("recovery", () => {
  test("tmux server killed: windows come back dormant (no claude), open resumes the latest session", async () => {
    const { thread: a } = await svc.createThread({ repoPath: repo, title: "a" });
    const { thread: b } = await svc.createThread({ repoPath: repo, title: "b" });
    svc.sessionStarted({ id: "sa", threadId: a.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    svc.setStatus(a.id, "working");
    store.upsertAgent(makeAgent({ id: "toolu_1", threadId: a.id, sessionId: "sa", status: "running" }));
    store.updateThread(b.id, { pinned: true });
    await until(a.id, "fake-claude cwd:");

    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    expect(await tmux.serverRunning()).toBe(false);

    // A fresh daemon process: new service (empty dormant set), same store.
    svc = makeService();
    events.length = 0;
    const report = await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock }).reconcile();
    expect(report.windowsRecreated.sort()).toEqual([a.id, b.id].sort());
    expect(report.resumed).toEqual([b.id]);
    expect(report.agentsInterrupted).toBe(1);
    expect(store.getAgent("toolu_1")?.status).toBe("interrupted");
    expect(store.getThread(a.id)?.status).toBe("idle");

    await until(a.id, `thread ${a.id} is dormant`);
    expect(await screen(a.id)).not.toContain("fake-claude");
    await until(b.id, "fake-claude args:"); // pinned: resumed eagerly (no session yet → new)

    // A second daemon restart with tmux alive keeps the dormant window dormant (no double launch).
    svc = makeService();
    const again = await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock }).reconcile();
    expect(again.windowsRecreated).toEqual([]);
    expect(svc.isDormant(a.id)).toBe(true);

    await svc.openThread(a.id);
    await until(a.id, "fake-claude args: --resume sa");
    expect(svc.isDormant(a.id)).toBe(false);
    await svc.openThread(a.id); // already running: no respawn
    expect((await screen(a.id)).match(/fake-claude args/g)).toHaveLength(1);
  });

  test("a dormant thread's first prompt starts claude with it", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    svc.sessionStarted({ id: "s9", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    await tmux.killWindow(thread.id);
    await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock }).reconcile();
    expect(svc.isDormant(thread.id)).toBe(true);
    await expectCode(svc.sendPrompt(thread.id, { text: "x", submit: false }), "conflict");
    await svc.sendPrompt(thread.id, { text: "continue please" });
    await until(thread.id, "fake-claude args: --resume s9 continue please");
  });

  test("orphan windows are reported, never killed", async () => {
    await tmux.ensureSession();
    await tmux.newWindow("stray", repo, {}, ["sleep", "60"]);
    const report = await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock }).reconcile();
    expect(report.orphanWindows).toContain("stray");
    expect(await tmux.hasWindow("stray")).toBe(true);
    await tmux.killWindow("stray");
  });
});

describe("review hardening", () => {
  test("a subdirectory registers its repository's top level (worktrees never land inside the repo)", async () => {
    mkdirSync(join(repo, "src"));
    const { project } = await svc.createProject({ repoPath: join(repo, "src") });
    expect(project.repoPath).toBe(repo);
    expect((await svc.createProject({ repoPath: repo })).created).toBe(false);
  });

  test("titles and names are single-line without control characters", async () => {
    const { project, thread } = await svc.createThread({
      repoPath: repo,
      projectName: "My\x1b]0;x\x07App",
      title: "line one\nline\x1b[31m two",
    });
    expect(project.name).toBe("My ]0;x App");
    expect(thread.title).toBe("line one line [31m two");
    svc.sessionStarted({ id: "s", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const { thread: fork } = await svc.forkThread(thread.id, { title: "\r\nfork\x00" });
    expect(fork.title).toBe("fork");
  });

  test("an undeterminable default branch is never read as merged", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    git(thread.worktreePath, "commit", "-q", "--allow-empty", "-m", "work");
    // Main checkout detached, no main/master, no origin: defaultBranch() cannot answer.
    git(repo, "checkout", "-q", "--detach");
    git(repo, "branch", "-m", "main", "trunk");
    await expectCode(svc.deleteThread(thread.id, { force: false }), "branch_unmerged");
    expect(git(repo, "branch", "--list", thread.branch)).not.toBe("");
    expect(existsSync(thread.worktreePath)).toBe(true);
    expect(await tmux.hasWindow(thread.id)).toBe(true);
    expect(await svc.deleteThread(thread.id, { force: true })).toMatchObject({ branchDeleted: true });
  });

  test("fork and delete of the same parent are serialised: a shared worktree is never pulled away", async () => {
    const { thread: parent } = await svc.createThread({ repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: parent.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const deleting = svc.deleteThread(parent.id, { force: false });
    const forking = svc.forkThread(parent.id, {});
    expect(await deleting).toMatchObject({ worktreeRemoved: true });
    await expectCode(forking, "not_found");
    expect(store.listThreads()).toEqual([]);

    const { thread: p2 } = await svc.createThread({ repoPath: repo });
    svc.sessionStarted({ id: "s2", threadId: p2.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const forking2 = svc.forkThread(p2.id, {});
    const deleting2 = svc.deleteThread(p2.id, { force: false });
    const { thread: fork } = await forking2;
    expect(await deleting2).toMatchObject({ worktreeRemoved: false });
    expect(existsSync(fork.worktreePath)).toBe(true);
  });
});
