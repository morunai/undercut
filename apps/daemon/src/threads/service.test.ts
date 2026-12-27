/**
 * DaemonThreadService + lazy recovery against a real SQLite store (:memory:), real git (temp repos) and
 * real tmux on a private test socket (`ccx-test-<pid>-svc`), with the fake claude script. Never the
 * default tmux server, never the real claude.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Thread } from "@ccx/protocol";
import { setFolderGate } from "../access";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { createHookIngestService, createUnmanagedSessions, type DaemonHookIngest } from "../hooks";
import { createIdProvider } from "../ids";
import { createRecovery } from "../recovery";
import { createStore, type SqliteStore } from "../store";
import { makeAgent, makeThread } from "../store/fixtures";
import { fakeClaudeBin, tempDir } from "../testing";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket } from "../tmux/testkit";
import { createClaudeProbe, writersUnknown } from "./adopt";
import { ElsewhereTracker } from "./elsewhere";
import type { LaunchContext } from "./launch";
import { DaemonThreadService, type ThreadServiceDeps } from "./service";
import { sessionTitleLines } from "./session-title";

setDefaultTimeout(30_000);

const SESSION = "ccxsvc";
const socket = privateSocket("svc");
const tmux = createTmuxServer({ socket, sessionName: SESSION, submitDelayMs: 30 });
const wm = createWorktreeManager();
const home = tempDir("svc-home-");
const ctx: LaunchContext = { claudeBin: fakeClaudeBin(), daemonUrl: "http://127.0.0.1:1", home };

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

function ingestFor(service: DaemonThreadService): DaemonHookIngest {
  return createHookIngestService({
    store,
    bus,
    threads: service,
    clock: systemClock,
    ids: createIdProvider(),
    exportsDir: tempDir("svc-exports-"),
    rateLimit: false,
  });
}

const recovery = () =>
  createRecovery({ store, tmux, threads: svc, bus, clock: systemClock, launch: ctx, staggerMs: 10 });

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

afterAll(() => killTestServer(socket));

describe("projects", () => {
  test("createProject is idempotent by canonical repo path and validates the repo", async () => {
    const a = await svc.createProject({ repoPath: repo, name: "App" });
    expect(a).toMatchObject({ created: true, project: { name: "App", repoPath: repo, pinned: false } });
    expect((await svc.createProject({ repoPath: `${repo}/` })).created).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["project.created"]);
    await expectCode(svc.createProject({ repoPath: "relative" }), "bad_request");
    await expectCode(svc.createProject({ repoPath: join(repo, "nope") }), "not_found");
  });
});

test("a prompt for an agent that was to take over and never got the text is refused, whoever sends it", async () => {
  const { thread } = await svc.createThread({ repoPath: repo });
  const handoff = { from: "codex", to: "claude", at: 1, state: "failed" as const, sessionId: "s" };
  store.updateThread(thread.id, { handoff });
  await until(thread.id, "❯");
  const before = await screen(thread.id);
  const sent = svc.sendPrompt(thread.id, { text: "go on with the cart" });
  expect(await sent.catch((e: Error) => e.message)).toContain("did not get the work");
  expect(await screen(thread.id)).toBe(before);
  // The first agent has it: like any thread.
  store.updateThread(thread.id, { handoff: { ...handoff, from: "claude", to: "codex" } });
  await expect(svc.sendPrompt(thread.id, { text: "go on with the cart" })).resolves.toMatchObject({ ok: true });
});

describe("createThread", () => {
  test("worktree + branch + tmux window running claude with the ccx env and the initial prompt", async () => {
    const { project, thread } = await svc.createThread({
      worktree: true,
      repoPath: repo,
      title: "Fix the cart!",
      prompt: "hello there",
    });
    expect(thread).toMatchObject({ projectId: project.id, title: "Fix the cart!", kind: "task", status: "idle" });
    expect(thread.tmuxWindow).toBe(thread.id);
    // Branch from the title (no prefix by default), folder named after the branch.
    expect(thread.branch).toBe("fix-the-cart");
    expect(thread.worktreePath as string).toBe(join(repo, "..", ".ccx-worktrees", "app", "fix-the-cart"));
    expect(thread).toMatchObject({ ownsWorktree: true, ownsBranch: true });
    expect(existsSync(join(thread.worktreePath as string, "README.md"))).toBe(true);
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
    await expectCode(svc.createThread({ worktree: true, projectId: "prj_missing" }), "not_found");
    await expectCode(svc.createThread({ projectId: project.id, worktree: false, branch: "x" }), "bad_request");
  });

  test("groupId puts the new thread in a group of its project; another project's group creates nothing", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const { project: other } = await svc.createProject({ repoPath: newRepo("other") });
    const group = svc.createGroup(project.id, { name: "Cart" });
    const foreign = svc.createGroup(other.id, { name: "Elsewhere" });
    const { thread } = await svc.createThread({ projectId: project.id, groupId: group.id });
    expect(thread.groupId).toBe(group.id);
    expect(events.find((e) => e.type === "thread.created")?.payload).toMatchObject({ thread: { groupId: group.id } });
    const before = store.listThreads().length;
    await expectCode(svc.createThread({ projectId: project.id, worktree: true, groupId: foreign.id }), "bad_request");
    expect(store.listThreads()).toHaveLength(before);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("a failed launch rolls back the row, the worktree and the branch", async () => {
    const broken: typeof tmux = Object.create(tmux, {
      newWindow: { value: async () => Promise.reject(new CcxError("internal", "tmux exploded")) },
    });
    const bad = makeService({ tmux: broken });
    await expectCode(bad.createThread({ worktree: true, repoPath: repo, title: "doomed" }), "internal");
    expect(store.listThreads()).toEqual([]);
    expect(git(repo, "branch", "--list", "doomed")).toBe("");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(["project.created"]);
  });
});

describe("titles", () => {
  test("placeholders are numbered, a first prompt names the thread, an explicit name is the user's", async () => {
    const { project, thread: a } = await svc.createThread({ repoPath: repo });
    const { thread: b } = await svc.createThread({ projectId: project.id, title: "New thread" });
    const { thread: c } = await svc.createThread({ projectId: project.id, prompt: "Fix the cart total\nmore" });
    const { thread: d } = await svc.createThread({ projectId: project.id, title: "Cart" });
    expect([a, b, c, d].map((t) => [t.title, t.titleSource])).toEqual([
      ["New thread", "default"],
      ["New thread 2", "default"],
      ["Fix the cart total", "prompt"],
      ["Cart", "user"],
    ]);
  });
});

describe("fork, prompt, status, updates", () => {
  test("fork without a conversation: 409 with a sentence for people (no ids); canFork says so up front", async () => {
    const { thread } = await svc.createThread({ repoPath: repo });
    expect(thread.canFork).toBe(false);
    const err = await svc.forkThread(thread.id, {}).catch((e: unknown) => e as CcxError);
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("conflict");
    expect((err as CcxError).message).toStartWith("Nothing to fork yet");
    expect((err as CcxError).message).not.toContain("thr_");
    store.insertThread({ ...thread, id: "thr_term1", tmuxWindow: "thr_term1", kind: "terminal" });
    const termErr = (await svc.forkThread("thr_term1", {}).catch((e: unknown) => e)) as CcxError;
    expect(termErr.message).toContain("type `claude`");
    // A session that never got a first message (no transcript) cannot be forked either.
    const noFile = makeService({ sessionExists: async () => false });
    svc.sessionStarted({ id: "s0", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const empty = (await noFile.forkThread(thread.id, {}).catch((e: unknown) => e)) as CcxError;
    expect(empty.message).toContain("no messages");
    expect(store.listThreads({ parentThreadId: thread.id })).toEqual([]);
  });

  test("D4 fork: preassigned --session-id, pending until SessionStart(fork) confirms it", async () => {
    const { thread: parent } = await svc.createThread({ worktree: true, repoPath: repo, title: "parent" });
    await expectCode(svc.forkThread(parent.id, {}), "conflict");

    const ingest = ingestFor(svc);
    await ingest.ingest({
      hookEvent: "SessionStart",
      threadId: parent.id,
      payload: { session_id: "sess-1", source: "startup", cwd: parent.worktreePath },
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
    const pending = shared.pendingSessionId as string;
    expect(pending).toMatch(/^[0-9a-f-]{36}$/);
    expect(shared.tmuxPaneId).toMatch(/^%\d+$/);
    await until(shared.id, `fake-claude args: --resume sess-1 --fork-session --session-id ${pending} go`);

    await ingest.ingest({
      hookEvent: "SessionStart",
      threadId: shared.id,
      payload: { session_id: pending, source: "fork", cwd: shared.worktreePath },
    });
    const confirmed = store.getThread(shared.id);
    expect(confirmed?.pendingSessionId).toBeUndefined();
    expect(confirmed?.activeSessionId).toBe(pending);

    const { thread: own } = await svc.forkThread(parent.id, { worktree: true });
    expect(own.title).toBe("parent (fork)");
    expect(own.worktreePath).not.toBe(parent.worktreePath);
    expect(git(repo, "rev-parse", own.branch as string)).toBe(git(repo, "rev-parse", parent.branch as string));
    await until(own.id, `fake-claude cwd: ${own.worktreePath}`);
    await expectCode(svc.forkThread("thr_missing", {}), "not_found");
  });

  test("a moved fork whose source thread was deleted re-runs from its recorded source, never the new parent", async () => {
    const service = makeService({ sessionExists: async () => false }); // the fork never wrote its transcript
    const { thread: a } = await service.createThread({ repoPath: repo, title: "A" });
    const { thread: b } = await service.createThread({ repoPath: repo, title: "B" });
    service.sessionStarted({
      id: "sess-a",
      threadId: a.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    service.sessionStarted({
      id: "sess-b",
      threadId: b.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 2,
      source: "startup",
    });
    store.markSessionHasMessages("sess-a"); // the source conversation has messages (its transcript was read)
    const { thread: c } = await service.forkThread(a.id, {});
    expect(c.forkedFromSessionId).toBe("sess-a");
    const pending = c.pendingSessionId as string;
    service.updateThread(c.id, { parentThreadId: b.id });
    await service.deleteThread(a.id, { force: true });
    expect(store.getThread(c.id)).toMatchObject({ parentThreadId: b.id, forkedFromSessionId: "sess-a" });
    expect(store.getThread(c.id)?.forkedFromThreadId).toBeUndefined();

    await tmux.killWindow(c.id);
    await service.openThread(c.id);
    await until(c.id, `fake-claude args: --resume sess-a --fork-session --session-id ${pending}`);
    expect(await screen(c.id)).not.toContain("sess-b");
    // Recovery (tmux lost the window) re-runs the same fork in its placeholder.
    await tmux.killWindow(c.id);
    const report = await createRecovery({
      store,
      tmux,
      threads: service,
      bus,
      clock: systemClock,
      launch: ctx,
      staggerMs: 1,
      sessionExists: async () => false,
    }).reconcile();
    expect(report.pendingForks).toContain(c.id);
    await service.openThread(c.id);
    await until(c.id, `fake-claude args: --resume sess-a --fork-session --session-id ${pending}`);

    // A fork with no recorded source at all is refused, not started from whatever it is nested under.
    const legacy = { ...(store.getThread(c.id) as Thread), id: "thr_legacyfork", tmuxWindow: "thr_legacyfork" };
    delete legacy.forkedFromSessionId;
    delete legacy.parentThreadId;
    store.insertThread({ ...legacy, sessionIds: [] });
    store.updateThread("thr_legacyfork", { parentThreadId: b.id }); // nested under B afterwards
    await expectCode(service.openThread("thr_legacyfork"), "conflict");
    expect(await tmux.hasWindow("thr_legacyfork")).toBe(false);
  });

  test("D25: prompts are pasted into an idle claude at an empty prompt, refused while busy", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    await until(thread.id, "❯");
    expect(await svc.sendPrompt(thread.id, { text: "run the tests" })).toEqual({ ok: true, delivery: "submitted" });
    await until(thread.id, "fake-claude got: run the tests");
    // Q10: a leading "/" is a prompt unless asCommand.
    await svc.sendPrompt(thread.id, { text: "/compact" });
    await until(thread.id, "fake-claude got:  /compact");
    await svc.sendPrompt(thread.id, { text: "/compact", asCommand: true });
    await until(thread.id, "fake-claude got: /compact");
    // D25.1: hook-state gate.
    svc.setStatus(thread.id, "working");
    await expectCode(svc.sendPrompt(thread.id, { text: "x" }), "conflict");
    svc.setStatus(thread.id, "idle");
    const gated = makeService({ pendingPermissions: () => 1 });
    await expectCode(gated.sendPrompt(thread.id, { text: "x" }), "conflict");
    await expectCode(svc.sendPrompt(thread.id, { text: "!rm -rf /" }), "bad_request");
    await expectCode(svc.sendPrompt("thr_missing", { text: "x" }), "not_found");
  });

  test("hook status mapping publishes thread.status once per change", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    const ingest = ingestFor(svc);
    const p = { session_id: "s-status", cwd: thread.worktreePath };
    await ingest.ingest({ hookEvent: "SessionStart", threadId: thread.id, payload: { ...p, source: "startup" } });
    events.length = 0;
    await ingest.ingest({ hookEvent: "UserPromptSubmit", threadId: thread.id, payload: { ...p, prompt: "a" } });
    await ingest.ingest({ hookEvent: "UserPromptSubmit", threadId: thread.id, payload: { ...p, prompt: "b" } });
    await ingest.ingest({
      hookEvent: "Notification",
      threadId: thread.id,
      payload: { ...p, notification_type: "permission_prompt" },
    });
    await ingest.ingest({ hookEvent: "Stop", threadId: thread.id, payload: p });
    await ingest.ingest({ hookEvent: "PreToolUse", threadId: thread.id, payload: p });
    expect(
      events
        .filter((e) => e.type === "thread.status")
        .map((e) => (e.type === "thread.status" ? `${e.payload.previousStatus}>${e.payload.status}` : "")),
    ).toEqual(["idle>working", "working>needs_input", "needs_input>idle"]);
    await expectCode(ingest.ingest({ hookEvent: "Stop", threadId: "thr_missing", payload: p }), "not_found");
  });

  test("updateThread: title, status note, pin and the user-set done (Q8)", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    events.length = 0;
    const t1 = svc.updateThread(thread.id, { title: " Fix\ncart ", statusNote: "running e2e" });
    expect(t1).toMatchObject({ title: "Fix cart", statusNote: "running e2e" });
    const t2 = svc.setStatusNote(thread.id, null);
    expect("statusNote" in t2).toBe(false);
    expect(svc.renameThread(thread.id, "Renamed").title).toBe("Renamed");
    expect(events.map((e) => e.type)).toEqual(["thread.updated", "thread.updated", "thread.updated"]);
    // A new prompt starts new work: the note of the last one goes.
    svc.setStatusNote(thread.id, "running e2e");
    svc.promptSubmitted(thread.id, "next");
    expect(store.getThread(thread.id)?.statusNote).toBeUndefined();
    expect(svc.updateThread(thread.id, { pinned: true }).pinned).toBe(true);
    events.length = 0;
    expect(svc.updateThread(thread.id, { done: true }).status).toBe("done");
    expect(events.map((e) => e.type)).toEqual(["thread.status", "thread.updated"]);
    expect(svc.updateThread(thread.id, { done: true }).status).toBe("done"); // no-op
    expect(svc.updateThread(thread.id, { done: false }).status).toBe("idle");
    await expectCode(() => svc.updateThread(thread.id, {}), "bad_request");
    await expectCode(() => svc.updateThread(thread.id, { title: "  " }), "bad_request");
    await expectCode(() => svc.updateThread("thr_missing", { title: "x" }), "not_found");
  });

  test("reopening a Done thread asks the screen whether Claude still works; a tab without Claude has none", async () => {
    const asked: string[] = [];
    svc = makeService({ recheckTurn: (id) => asked.push(id) });
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    const tab = store.insertThread(makeThread({ id: "thr_tab", kind: "terminal", projectId: thread.projectId }));
    for (const id of [thread.id, tab.id]) {
      svc.updateThread(id, { done: true });
      expect(asked).toEqual([]);
      svc.updateThread(id, { done: false });
      expect(asked.splice(0)).toEqual(id === thread.id ? [thread.id] : []);
    }
  });

  test("updateThread icon: the user's choice wins over Claude's, null brings the derived one back", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    const set = (icon: string | null, by?: "user" | "claude") => svc.updateThread(thread.id, { icon }, by).icon;
    expect(thread.icon).toBeUndefined();
    events.length = 0;
    expect(set("docs", "claude")).toEqual({ kind: "docs", setBy: "claude" });
    expect(set("docs", "claude")).toEqual({ kind: "docs", setBy: "claude" }); // again: no event
    expect(events.map((e) => e.type)).toEqual(["thread.updated"]);
    // The user agrees with Claude's choice: theirs from now on.
    expect(set("docs")).toEqual({ kind: "docs", setBy: "user" });
    events.length = 0;
    expect(set("auth", "claude")).toEqual({ kind: "docs", setBy: "user" });
    expect(set(null, "claude")).toEqual({ kind: "docs", setBy: "user" });
    expect(events).toEqual([]);
    // The rest of Claude's request still applies.
    expect(svc.updateThread(thread.id, { title: "Named", icon: "auth" }, "claude")).toMatchObject({
      title: "Named",
      icon: { kind: "docs", setBy: "user" },
    });
    // A name only a newer app knows is kept as it is.
    expect(set("from-a-newer-app")).toEqual({ kind: "from-a-newer-app", setBy: "user" });
    // Automatic: Claude may choose again.
    expect(set(null)).toBeUndefined();
    expect(set(null)).toBeUndefined();
    expect(set("auth", "claude")).toEqual({ kind: "auth", setBy: "claude" });
  });

  test("a re-announced session keeps its start time", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    const base = { threadId: thread.id, transcriptPath: "/a.jsonl", cwd: "/w" };
    svc.sessionStarted({ ...base, id: "s1", startedAt: 100, source: "startup" });
    svc.sessionStarted({ ...base, id: "s2", startedAt: 200, source: "clear" });
    svc.sessionStarted({ ...base, id: "s1", startedAt: 300, source: "resume", transcriptPath: "" });
    expect(store.getSession("s1")).toMatchObject({ startedAt: 100, transcriptPath: "/a.jsonl" });
    expect(store.getThread(thread.id)).toMatchObject({ sessionIds: ["s1", "s2"], activeSessionId: "s1" });
  });

  test("D30: the folder-trust dialog sets awaitingTrust; trust is refused without a dialog", async () => {
    const dir = tempDir("svc-trust-");
    const bin = join(dir, "trusting-claude");
    writeFileSync(
      bin,
      "#!/bin/sh\necho 'Quick safety check: Is this a project you created or one you trust?'\necho '❯ No, exit'\necho '  Yes, I trust this folder'\nexec cat\n",
    );
    chmodSync(bin, 0o755);
    const probing = makeService({
      launch: { ...ctx, claudeBin: bin },
      trustProbe: { attempts: 40, intervalMs: 50 },
    });
    const { thread } = await probing.createThread({ worktree: true, repoPath: repo });
    await waitFor(() => store.getThread(thread.id)?.awaitingTrust);
    // It waits for the user: lists, counts and notifications go by the status.
    await waitFor(() => store.getThread(thread.id)?.status === "needs_input");
    // Claude quit at the question: nothing is asked any more.
    events.length = 0;
    probing.setStatus(thread.id, "exited");
    expect(store.getThread(thread.id)?.awaitingTrust).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(["thread.status", "thread.updated"]);
    probing.dispose();

    const { thread: plain } = await svc.createThread({ worktree: true, repoPath: repo });
    await until(plain.id, "❯");
    await expectCode(svc.trustThread(plain.id), "conflict");
  });

  test("unmanaged threads have no window: no prompt, open or trust; delete never touches their directory", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const outside = tempDir("svc-outside-");
    store.insertThread({
      id: "thr_unmanaged1",
      projectId: project.id,
      title: "Terminal session",
      kind: "issue",
      worktreePath: outside,
      branch: "",
      tmuxWindow: "",
      status: "idle",
      sessionIds: [],
      pinned: false,
      unmanaged: true,
      createdAt: 1,
      updatedAt: 1,
    });
    await expectCode(svc.sendPrompt("thr_unmanaged1", { text: "x" }), "conflict");
    await expectCode(svc.openThread("thr_unmanaged1"), "conflict");
    await expectCode(svc.trustThread("thr_unmanaged1"), "conflict");
    expect(await svc.deleteThread("thr_unmanaged1", { force: true })).toMatchObject({
      windowKilled: false,
      worktreeRemoved: false,
      branchDeleted: false,
    });
    expect(existsSync(outside)).toBe(true);
  });
});

describe("moving threads in the tree (un-nest / re-nest)", () => {
  test("a fork moves to the top level and back; history stays; cycles and other projects are refused", async () => {
    const { thread: parent } = await svc.createThread({ repoPath: repo, title: "parent" });
    store.updateThread(parent.id, { activeSessionId: null });
    ingestFor(svc);
    await svc.sessionStarted({
      id: "sess-parent",
      threadId: parent.id,
      transcriptPath: "",
      cwd: repo,
      startedAt: 1,
      source: "startup",
    });
    const { thread: fork } = await svc.forkThread(parent.id, { title: "fork" });
    expect(fork).toMatchObject({ kind: "fork", parentThreadId: parent.id, forkedFromThreadId: parent.id });
    expect(fork.userDetached).toBeUndefined();

    events.length = 0;
    const top = svc.updateThread(fork.id, { parentThreadId: null });
    expect(top.parentThreadId).toBeUndefined();
    expect(top).toMatchObject({ kind: "fork", forkedFromThreadId: parent.id, userDetached: true });
    expect(events.map((e) => e.type)).toEqual(["thread.updated"]);
    // Idempotent.
    expect(() => svc.updateThread(fork.id, { parentThreadId: null })).toThrow(/nothing to update/);

    // Auto-detection never nests it again: the fork point resolving, or the session being reported again.
    svc.forkPointResolved(fork.id, { uuid: "u-1" });
    const sid = store.getThread(fork.id)?.pendingSessionId ?? "sess-fork";
    await svc.sessionStarted({
      id: sid,
      threadId: fork.id,
      transcriptPath: "",
      cwd: repo,
      startedAt: 2,
      source: "resume",
    });
    expect(
      svc.forkDetected({
        sessionId: sid,
        transcriptPath: "",
        parentSessionId: "sess-parent",
        parentThreadId: parent.id,
        via: "fork",
        method: "uuid-overlap",
        at: 2,
      } as Parameters<typeof svc.forkDetected>[0]),
    ).toBeUndefined();
    expect(store.getThread(fork.id)).toMatchObject({ userDetached: true, forkPointMessageUuid: "u-1" });
    expect(store.getThread(fork.id)?.parentThreadId).toBeUndefined();

    // Re-nest manually: clears the flag.
    const back = svc.updateThread(fork.id, { parentThreadId: parent.id });
    expect(back).toMatchObject({ parentThreadId: parent.id, forkedFromThreadId: parent.id });
    expect(back.userDetached).toBeUndefined();

    // Refused: itself, a descendant (cycle), unknown, another project.
    await expectCode(() => svc.updateThread(fork.id, { parentThreadId: fork.id }), "bad_request");
    await expectCode(() => svc.updateThread(parent.id, { parentThreadId: fork.id }), "bad_request");
    await expectCode(() => svc.updateThread(fork.id, { parentThreadId: "thr_missing" }), "bad_request");
    const { thread: other } = await svc.createThread({ repoPath: newRepo("other"), title: "other" });
    await expectCode(() => svc.updateThread(fork.id, { parentThreadId: other.id }), "bad_request");
    // Any thread of the project can become a parent (not only the fork's origin).
    const { thread: sibling } = await svc.createThread({ repoPath: repo, title: "sibling" });
    expect(svc.updateThread(fork.id, { parentThreadId: sibling.id }).parentThreadId).toBe(sibling.id);
    expect(store.getThread(fork.id)?.forkedFromThreadId).toBe(parent.id);
  });
});

describe("open elsewhere (no second writer)", () => {
  test("a session open in another terminal is not started or released here; take over first", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, title: "away" });
    await until(thread.tmuxWindow, "fake-claude args:");
    await tmux.killWindow(thread.tmuxWindow);
    store.updateThread(thread.id, {
      openElsewhere: { pid: 4242, pids: [4242], sessionId: "s1", duplicate: false, since: 1, app: "Warp" },
    });
    await recovery().reconcile(); // lazy placeholder, held
    expect(await tmux.isLazy(thread.tmuxWindow)).toBe(true);
    await expectCode(svc.openThread(thread.id), "conflict");
    await expectCode(svc.sendPrompt(thread.id, { text: "hi" }), "conflict");
    expect(await tmux.tryRelease(thread.tmuxWindow)).toBe(false); // the tmux hooks cannot release it either
    // The outside writer is gone (scan clears openElsewhere and frees the hold): opening works again.
    store.updateThread(thread.id, { openElsewhere: null });
    svc.holdChanged(thread.id, false);
    await Bun.sleep(100);
    await svc.openThread(thread.id);
    expect(await tmux.isLazy(thread.tmuxWindow)).toBe(false);
  });

  test("a session resumed elsewhere since the last scan: opening or prompting re-detects first, starts nothing", async () => {
    const outside = { pid: 4343, pids: [4343], sessionId: "s1", duplicate: false, since: 1, app: "Warp" };
    let scans = 0;
    const service = makeService({
      // What ElsewhereTracker.scan finds now (the persisted value is stale: nothing was open at the last scan).
      refreshElsewhere: async () => {
        scans++;
        for (const t of store.listThreads())
          if (t.activeSessionId === "s1") store.updateThread(t.id, { openElsewhere: outside });
      },
    });
    const { thread } = await service.createThread({ repoPath: repo, title: "exited" });
    service.sessionStarted({
      id: "s1",
      threadId: thread.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    await tmux.killWindow(thread.tmuxWindow);
    expect(store.getThread(thread.id)?.openElsewhere).toBeUndefined();
    await expectCode(service.openThread(thread.id), "conflict");
    await expectCode(service.sendPrompt(thread.id, { text: "hi" }), "conflict");
    expect(scans).toBe(2);
    expect(await tmux.hasWindow(thread.tmuxWindow)).toBe(false);
  });

  test("a scan for outside writers that failed refuses to start (409 writers_unknown), never starts claude", async () => {
    const service = makeService({ refreshElsewhere: async () => false });
    const { thread } = await service.createThread({ repoPath: repo, title: "unknown" });
    service.sessionStarted({
      id: "s9",
      threadId: thread.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    await tmux.killWindow(thread.tmuxWindow);
    await expectCode(service.openThread(thread.id), "writers_unknown");
    await expectCode(service.sendPrompt(thread.id, { text: "hi" }), "writers_unknown");
    expect(await tmux.hasWindow(thread.tmuxWindow)).toBe(false);
  });

  test("start-up: an outside writer found by the first scan keeps recovery from releasing a pinned thread", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, title: "pinned" });
    svc.sessionStarted({
      id: "s-pin",
      threadId: thread.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    svc.updateThread(thread.id, { pinned: true });
    await tmux.killWindow(thread.tmuxWindow);
    // The daemon was down while the session was resumed in Warp; the store does not know yet.
    const tracker = new ElsewhereTracker({
      store,
      bus,
      tmux,
      clock: systemClock,
      threads: svc,
      intervalMs: 0,
      processes: {
        list: async () => [
          { pid: 10, ppid: 1, comm: "stable", args: "/Applications/Warp.app/Contents/MacOS/stable" },
          { pid: 4545, ppid: 10, tty: "ttys009", comm: "claude", args: "claude --resume s-pin", started: "x" },
        ],
      },
    });
    await tracker.scan(); // what startDaemon does before recovery
    const report = await recovery().reconcile();
    expect(report.resumed).not.toContain(thread.id);
    expect(await tmux.isLazy(thread.tmuxWindow)).toBe(true);
    expect(store.getThread(thread.id)?.openElsewhere?.pids).toEqual([4545]);
  });
});

describe("adoptThread (Move into ccx)", () => {
  test("refuses while claude still runs in the folder; force adopts into a resuming window without a worktree", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const outside = tempDir("svc-adopt-");
    store.insertThread({
      id: "thr_adopt1",
      projectId: project.id,
      title: "From Warp",
      kind: "issue",
      cwd: outside,
      worktreePath: "",
      branch: "",
      tmuxWindow: "",
      status: "idle",
      sessionIds: [],
      activeSessionId: "11111111-2222-4333-8444-555555555555",
      pinned: false,
      unmanaged: true,
      createdAt: 1,
      updatedAt: 1,
    });
    const busy = makeService({
      claudeProbe: { claudesIn: async () => [{ pid: 4242, started: "x", evidence: "none", args: "claude -c" }] },
    });
    await expectCode(busy.adoptThread("thr_adopt1"), "conflict");
    expect(store.getThread("thr_adopt1")?.unmanaged).toBe(true);

    const adopted = await busy.adoptThread("thr_adopt1", { force: true });
    expect(adopted.unmanaged).toBeUndefined();
    expect(adopted.tmuxWindow).toBe("thr_adopt1");
    const wins = await tmux.listWindows();
    expect(wins.some((w) => w.name === "thr_adopt1")).toBe(true);
    await expectCode(busy.adoptThread("thr_adopt1"), "conflict"); // already managed
  });

  function outsideThread(projectId: string, id: string, cwd: string): void {
    store.insertThread({
      id,
      projectId,
      title: "From Warp",
      kind: "issue",
      cwd,
      worktreePath: "",
      branch: "",
      tmuxWindow: "",
      status: "idle",
      sessionIds: [],
      activeSessionId: "11111111-2222-4333-8444-777777777777",
      pinned: false,
      unmanaged: true,
      createdAt: 1,
      updatedAt: 1,
    });
  }

  test("check, confirm and move: only the confirmed unknown writer is accepted", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    outsideThread(project.id, "thr_adopt3", tempDir("svc-adopt3-"));
    const bare = { pid: 77, started: "Tue Dec 15 01:00:00 2026", evidence: "none" as const, args: "claude" };
    const service = makeService({ claudeProbe: { claudesIn: async () => [bare] } });
    const check = await service.checkAdopt("thr_adopt3");
    expect(check).toMatchObject({
      ok: false,
      needsConfirmation: true,
      writers: [{ pid: 77, verdict: "unknown_session" }],
    });
    expect(check.reason).toContain("pid 77");
    await expectCode(service.adoptThread("thr_adopt3", { confirm: [{ pid: 77, started: "other" }] }), "conflict");
    const moved = await service.adoptThread("thr_adopt3", { confirm: [{ pid: 77, started: bare.started }] });
    expect(moved.unmanaged).toBeUndefined();
    expect((await tmux.listWindows()).some((w) => w.name === "thr_adopt3")).toBe(true);
  });

  test("a claude that appears between the check and the launch: nothing is started, the thread stays outside", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    outsideThread(project.id, "thr_adopt4", tempDir("svc-adopt4-"));
    let calls = 0;
    const service = makeService({
      claudeProbe: {
        claudesIn: async () => (++calls === 1 ? [] : [{ pid: 88, started: "t", evidence: "none", args: "claude -c" }]),
      },
    });
    await expectCode(service.adoptThread("thr_adopt4"), "conflict");
    expect(calls).toBe(2);
    const after = store.getThread("thr_adopt4");
    expect(after).toMatchObject({ unmanaged: true, tmuxWindow: "", status: "idle" });
    expect((await tmux.listWindows()).some((w) => w.name === "thr_adopt4")).toBe(false);
  });

  test('QA P0: a failed cwd lookup is unknown, never "no writers": preflight, POST (also forced) and the final check refuse', async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const folder = realpathSync(tempDir("svc-adopt6-"));
    outsideThread(project.id, "thr_adopt6", folder);
    // A controlled `claude -c` in the folder (fake process table); the cwd lookup can be made to fail.
    const ps = [
      { pid: 18503, ppid: 1, comm: "claude", args: "claude -c", started: "Tue Dec 15 09:20:02 2026" },
      { pid: 1, ppid: 0, comm: "launchd", args: "/sbin/launchd" },
    ];
    let lookup: "ok" | "empty" | "throws" = "ok";
    const probe = createClaudeProbe({
      processes: { list: async () => ps },
      cwdOf: async (pids) => {
        if (lookup === "throws") throw new Error("lsof failed (exit 2)");
        return new Map(lookup === "ok" ? pids.map((p) => [p, folder] as const) : []);
      },
      alive: () => true,
    });
    const service = makeService({ claudeProbe: probe });
    expect(await service.checkAdopt("thr_adopt6")).toMatchObject({ ok: false, needsConfirmation: true });

    for (const failure of ["empty", "throws"] as const) {
      lookup = failure;
      const check = await service.checkAdopt("thr_adopt6");
      expect(check).toMatchObject({ ok: false, needsConfirmation: false, writersUnknown: true, writers: [] });
      expect(check.reason).toContain("could not check");
      await expectCode(service.adoptThread("thr_adopt6"), "writers_unknown");
      await expectCode(service.adoptThread("thr_adopt6", { force: true }), "writers_unknown");
      await expectCode(
        service.adoptThread("thr_adopt6", { confirm: [{ pid: 18503, started: "Tue Dec 15 09:20:02 2026" }] }),
        "writers_unknown",
      );
    }
    expect(store.getThread("thr_adopt6")).toMatchObject({ unmanaged: true, tmuxWindow: "" });
    expect((await tmux.listWindows()).some((w) => w.name === "thr_adopt6")).toBe(false);

    // The final check right before the launch: the first lookup works (no claude there), the second fails.
    let calls = 0;
    const flaky = makeService({
      claudeProbe: {
        claudesIn: async (cwd) => {
          if (++calls === 1) return [];
          throw writersUnknown(cwd, "lsof did not answer within 5s");
        },
      },
    });
    await expectCode(flaky.adoptThread("thr_adopt6"), "writers_unknown");
    expect(calls).toBe(2);
    expect(store.getThread("thr_adopt6")).toMatchObject({ unmanaged: true, tmuxWindow: "" });
    expect((await tmux.listWindows()).some((w) => w.name === "thr_adopt6")).toBe(false);
  });

  test("the same session running elsewhere is refused even with force", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    outsideThread(project.id, "thr_adopt5", tempDir("svc-adopt5-"));
    const same = {
      pid: 99,
      started: "t",
      evidence: "args" as const,
      sessionId: "11111111-2222-4333-8444-777777777777",
      args: "claude --resume 11111111-2222-4333-8444-777777777777",
    };
    const service = makeService({ claudeProbe: { claudesIn: async () => [same] } });
    expect((await service.checkAdopt("thr_adopt5")).needsConfirmation).toBe(false);
    await expectCode(service.adoptThread("thr_adopt5", { force: true }), "conflict");
    expect(store.getThread("thr_adopt5")?.unmanaged).toBe(true);
  });

  test("a user-made linked worktree adopted into ccx is never removed by thread or project delete", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    const userWt = join(repo, ".worktrees", "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", userWt);
    store.insertThread({
      id: "thr_adopt2",
      projectId: project.id,
      title: "From Warp",
      kind: "issue",
      cwd: userWt,
      worktreePath: "",
      branch: "feature",
      tmuxWindow: "",
      status: "idle",
      sessionIds: [],
      activeSessionId: "11111111-2222-4333-8444-666666666666",
      pinned: false,
      unmanaged: true,
      createdAt: 1,
      updatedAt: 1,
    });
    const adopted = await makeService({ claudeProbe: { claudesIn: async () => [] } }).adoptThread("thr_adopt2", {
      force: true,
    });
    expect(adopted).toMatchObject({ worktreePath: userWt });
    expect(adopted.ownsWorktree).toBeUndefined();
    const res = await svc.deleteProject(project.id, { force: true });
    expect(res.threads).toEqual([
      expect.objectContaining({ threadId: "thr_adopt2", worktreeRemoved: false, branchDeleted: false }),
    ]);
    expect(existsSync(userWt)).toBe(true);
    expect(git(repo, "branch", "--list", "feature")).toContain("feature");
  });

  test("a ccx-made worktree is owned (and removed with its thread); ownership passes to a fork sharing it", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, title: "own", worktree: true });
    expect(thread).toMatchObject({ ownsWorktree: true, ownsBranch: true });
    const { thread: plain } = await svc.createThread({ repoPath: repo, title: "plain" });
    expect(plain.ownsWorktree).toBeUndefined();
  });
});

describe("deleteThread", () => {
  test("merged branch: window, worktree and branch go; children become top-level", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const { thread: child } = await svc.forkThread(thread.id, { worktree: true });
    events.length = 0;
    const preview = await svc.previewDeleteThread(thread.id, { force: false });
    const res = await svc.deleteThread(thread.id, { force: false });
    expect(res).toMatchObject({
      threadId: thread.id,
      windowKilled: true,
      worktreeRemoved: true,
      branchDeleted: true,
      worktree: { path: thread.worktreePath as string, action: "remove" },
      branch: { name: thread.branch as string, action: "delete" },
    });
    expect(res.keptWorktree).toBeUndefined();
    // The preview said exactly that.
    expect(preview).toMatchObject({
      closesTab: true,
      worktree: res.worktree as object,
      branch: res.branch as object,
      mainRepoTouched: false,
      requiresForce: false,
      conversationKept: true,
      childrenMovedToTopLevel: [child.id],
    });
    expect(res.stopped?.map((p) => p.what)).toEqual(preview.processes.map((p) => p.what));
    expect(existsSync(thread.worktreePath as string)).toBe(false);
    expect(git(repo, "branch", "--list", thread.branch as string)).toBe("");
    expect(await tmux.hasWindow(thread.id)).toBe(false);
    expect(store.getThread(child.id)?.parentThreadId).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(["thread.deleted", "thread.updated"]);
    await expectCode(svc.deleteThread(thread.id, { force: false }), "not_found");
  });

  test("removing a dirty worktree needs discardChanges (409 worktree_dirty); nothing changes without it", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    writeFileSync(join(thread.worktreePath as string, "wip.txt"), "x");
    await expectCode(svc.deleteThread(thread.id, { force: false, removeWorktree: true }), "worktree_dirty");
    expect(store.getThread(thread.id)).toBeDefined();
    expect(await tmux.hasWindow(thread.id)).toBe(true);
    expect(existsSync(join(thread.worktreePath as string, "wip.txt"))).toBe(true);
    const res = await svc.deleteThread(thread.id, { force: false, removeWorktree: true, discardChanges: true });
    expect(res).toMatchObject({ windowKilled: true, worktreeRemoved: true, branchDeleted: true });
    expect(git(repo, "branch", "--list", thread.branch as string)).toBe("");
  });

  test("commits on no branch would go with the folder: it stays unless they are discarded", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title: "detached" });
    const path = thread.worktreePath as string;
    git(path, "checkout", "-q", "--detach");
    expect((await svc.previewDeleteThread(thread.id, { force: false })).worktree?.action).toBe("remove");
    git(path, "commit", "-q", "--allow-empty", "-m", "only here");
    const { worktree } = await svc.previewDeleteThread(thread.id, { force: false });
    expect(worktree).toMatchObject({ action: "keep", reason: "unmerged", defaultChecked: false, looseCommits: 1 });
    expect(worktree?.reasonText).toContain("1 commit on no branch");
    await expectCode(svc.deleteThread(thread.id, { force: false, removeWorktree: true }), "worktree_dirty");
    expect(await tmux.hasWindow(thread.id)).toBe(true);
    // A branch holds them now.
    git(path, "branch", "rescued");
    expect((await svc.deleteThread(thread.id, { force: false })).worktreeRemoved).toBe(true);
  });

  test("a folder with submodules is removed too, but not with commits that were never pushed", async () => {
    const lib = join(tempDir("svc-sub-"), "lib");
    mkdirSync(lib);
    git(lib, "init", "-q", "-b", "main");
    git(lib, "commit", "-q", "--allow-empty", "-m", "lib");
    const add = async (title: string) => {
      const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title });
      const path = thread.worktreePath as string;
      git(path, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "lib");
      git(path, "commit", "-q", "-m", "add lib");
      return { id: thread.id, path };
    };
    const clean = await add("with submodule");
    expect((await svc.deleteThread(clean.id, { force: false })).worktreeRemoved).toBe(true);
    expect(existsSync(clean.path)).toBe(false);

    const work = await add("work in submodule");
    git(join(work.path, "lib"), "commit", "-q", "--allow-empty", "-m", "not pushed");
    git(work.path, "commit", "-q", "-a", "-m", "move lib");
    expect((await svc.previewDeleteThread(work.id, { force: false })).worktree).toMatchObject({
      action: "keep",
      looseCommits: 1,
    });
  });

  test("defaults: a dirty worktree stays; a clean one goes and an unmerged branch stays (aheadBy)", async () => {
    const { thread: dirty } = await svc.createThread({ worktree: true, repoPath: repo, title: "dirty" });
    writeFileSync(join(dirty.worktreePath as string, "wip.txt"), "x");
    const kept = await svc.deleteThread(dirty.id, { force: false });
    expect(kept).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
      keptWorktree: dirty.worktreePath as string,
      worktree: { action: "keep", reason: "dirty", owned: true, defaultChecked: false, dirtyFiles: 1 },
      branch: { name: "dirty", action: "keep", reason: "worktree_kept", owned: true },
    });
    expect(existsSync(join(dirty.worktreePath as string, "wip.txt"))).toBe(true);

    const { thread: work } = await svc.createThread({ worktree: true, repoPath: repo, title: "work" });
    git(work.worktreePath as string, "commit", "-q", "--allow-empty", "-m", "one");
    git(work.worktreePath as string, "commit", "-q", "--allow-empty", "-m", "two");
    const preview = await svc.previewDeleteThread(work.id, { force: false });
    expect(preview).toMatchObject({
      requiresForce: false,
      worktree: { action: "remove", owned: true, defaultChecked: true, dirtyFiles: 0 },
      branch: {
        name: "work",
        action: "keep",
        reason: "unmerged",
        owned: true,
        defaultChecked: false,
        merged: false,
        aheadBy: 2,
      },
    });
    expect(preview.branch?.reasonText).toContain("2 commits");
    const res = await svc.deleteThread(work.id, { force: false });
    expect(res).toMatchObject({ worktreeRemoved: true, branchDeleted: false, branch: preview.branch });
    expect(existsSync(work.worktreePath as string)).toBe(false);
    expect(git(repo, "branch", "--list", "work")).not.toBe("");

    // Explicitly asked for, with the tip the user saw: an unmerged owned branch is deleted.
    const { thread: drop } = await svc.createThread({ worktree: true, repoPath: repo, title: "drop" });
    git(drop.worktreePath as string, "commit", "-q", "--allow-empty", "-m", "x");
    const tip = git(drop.worktreePath as string, "rev-parse", "HEAD");
    expect(await svc.deleteThread(drop.id, { force: false, deleteBranch: true, branchTip: tip })).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: true,
      branch: { action: "delete", aheadBy: 1, merged: false, commit: tip },
    });
  });

  test("QA P1: a deleted conversation stays dismissed; an old transcript is not a live user of the checkout", async () => {
    const { thread: parent } = await svc.createThread({ worktree: true, repoPath: repo, title: "parent" });
    const wt = parent.worktreePath as string;
    const P = "9815bb04-0000-4000-8000-000000000001";
    svc.sessionStarted({ id: P, threadId: parent.id, transcriptPath: "", cwd: wt, startedAt: 1, source: "startup" });
    store.markSessionHasMessages(P);
    const { thread: fork } = await svc.forkThread(parent.id, {});
    expect(fork.worktreePath).toBe(wt);
    // Deleting the parent: the fork takes the folder over.
    expect(await svc.deleteThread(parent.id, { force: false })).toMatchObject({ worktreeRemoved: false });
    const deletedAt = Date.now();
    expect(store.sessionDismissedAt(P)).toBeGreaterThanOrEqual(deletedAt - 5000);

    // "Restart": the transcript is found again (written before the delete), its dying SessionEnd hook arrives.
    const unmanaged = createUnmanagedSessions({ store, bus, ids: createIdProvider(), clock: systemClock });
    expect(unmanaged.adopt({ sessionId: P, cwd: wt, at: Date.now(), activityAt: deletedAt - 60_000 })).toBeUndefined();
    expect(unmanaged.adopt({ sessionId: P, cwd: wt, at: Date.now() })).toBeUndefined();
    await ingestFor(svc).ingest({
      hookEvent: "SessionEnd",
      payload: { session_id: P, cwd: wt, reason: "other" },
    });
    expect(store.listThreads({ unmanaged: true })).toEqual([]);
    const preview = await svc.previewDeleteThread(fork.id, { force: false });
    expect(preview.worktree).toMatchObject({ action: "remove", defaultChecked: true });

    // Resumed in another terminal after the delete (new writes): it shows up again, as history only.
    const back = unmanaged.adopt({ sessionId: P, cwd: wt, at: Date.now(), activityAt: Date.now() + 60_000 });
    expect(back).toMatchObject({ unmanaged: true, activeSessionId: P });
    expect(store.sessionDismissedAt(P)).toBeUndefined();
    // A dormant outside transcript does not make the fork's folder "shared"; a live claude on it does.
    expect((await svc.previewDeleteThread(fork.id, { force: false })).worktree).toMatchObject({ action: "remove" });
    store.updateThread(back?.id as string, {
      openElsewhere: { pid: 4242, pids: [4242], sessionId: P, duplicate: false, since: 1 },
    });
    expect((await svc.previewDeleteThread(fork.id, { force: false })).worktree).toMatchObject({
      action: "keep",
      reason: "shared",
    });
  });

  test("QA P1: a clean checkout with a unique ignored file is kept by default; build output is not a reason", async () => {
    writeFileSync(join(repo, ".gitignore"), ".env.local\nnode_modules/\ndist/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore");
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title: "ignored file" });
    const wt = thread.worktreePath as string;
    mkdirSync(join(wt, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(wt, "node_modules", "left-pad", "index.js"), "x");
    mkdirSync(join(wt, "dist"));
    writeFileSync(join(wt, "dist", "app.js"), "x");
    writeFileSync(join(wt, ".env.local"), "SECRET=unique-and-not-in-git\n");
    const preview = await svc.previewDeleteThread(thread.id, { force: false });
    expect(preview.worktree).toMatchObject({
      action: "keep",
      reason: "ignored_files",
      defaultChecked: false,
      dirtyFiles: 0,
      ignoredFiles: [".env.local"],
      ignoredCount: 1,
      buildOutput: ["dist/", "node_modules/"],
    });
    expect(preview.worktree?.reasonText).toContain(".env.local");
    // Explicit removal without discardChanges: 409, nothing changes.
    await expectCode(svc.deleteThread(thread.id, { force: false, removeWorktree: true }), "worktree_dirty");
    expect(existsSync(join(wt, ".env.local"))).toBe(true);
    // The defaults keep the folder (and the file).
    const kept = await svc.deleteThread(thread.id, { force: false });
    expect(kept).toMatchObject({ worktreeRemoved: false, keptWorktree: wt });
    expect(readFileSync(join(wt, ".env.local"), "utf8")).toContain("unique");

    // Only build output: removed by default without a question.
    const { thread: built } = await svc.createThread({ worktree: true, repoPath: repo, title: "built" });
    mkdirSync(join(built.worktreePath as string, "node_modules"));
    writeFileSync(join(built.worktreePath as string, "node_modules", "x.js"), "x");
    const p = await svc.previewDeleteThread(built.id, { force: false });
    expect(p.worktree).toMatchObject({ action: "remove", defaultChecked: true, buildOutput: ["node_modules/"] });
    expect(p.worktree?.ignoredFiles).toBeUndefined();
    expect(await svc.deleteThread(built.id, { force: false })).toMatchObject({ worktreeRemoved: true });
    expect(existsSync(built.worktreePath as string)).toBe(false);

    // Explicit removal with discardChanges removes a folder holding a unique ignored file.
    const { thread: drop } = await svc.createThread({ worktree: true, repoPath: repo, title: "drop env" });
    writeFileSync(join(drop.worktreePath as string, ".env.local"), "x");
    const gone = await svc.deleteThread(drop.id, { force: false, removeWorktree: true, discardChanges: true });
    expect(gone).toMatchObject({ worktreeRemoved: true });
    expect(existsSync(drop.worktreePath as string)).toBe(false);
  });

  test("QA P0: a gone upstream is not proof of merge; unmerged work keeps its branch (defaults, project removal)", async () => {
    // A local bare origin; the managed branch is pushed with tracking, deleted on the remote, then committed to.
    const origin = join(realpathSync(tempDir("svc-origin-")), "origin.git");
    spawnSync("git", ["clone", "-q", "--bare", repo, origin]);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    const gone = async (title: string) => {
      const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title });
      const wt = thread.worktreePath as string;
      const branch = thread.branch as string;
      git(wt, "push", "-q", "-u", "origin", branch);
      git(repo, "push", "-q", "origin", "--delete", branch);
      git(wt, "commit", "-q", "--allow-empty", "-m", "Unique local change");
      git(repo, "fetch", "-q", "--prune", "origin");
      expect(git(repo, "for-each-ref", "--format=%(upstream:track)", `refs/heads/${branch}`)).toBe("[gone]");
      return { thread, branch, sha: git(wt, "rev-parse", "HEAD") };
    };
    const a = await gone("gone pr");
    const preview = await svc.previewDeleteThread(a.thread.id, { force: false });
    expect(preview.worktree).toMatchObject({ action: "remove", defaultChecked: true });
    expect(preview.branch).toMatchObject({
      action: "keep",
      reason: "unmerged",
      merged: false,
      aheadBy: 1,
      defaultChecked: false,
      commit: a.sha,
    });
    // Accepting the defaults: the clean folder goes, the branch (the last reference to the commit) stays.
    const res = await svc.deleteThread(a.thread.id, { force: false });
    expect(res).toMatchObject({ worktreeRemoved: true, branchDeleted: false });
    expect(git(repo, "for-each-ref", "--contains", a.sha, "--format=%(refname)")).toContain(`refs/heads/${a.branch}`);

    // Project removal applies the same proof.
    const b = await gone("gone two");
    const removed = await svc.deleteProject(b.thread.projectId, { force: true });
    expect(removed.threads[0]?.branch).toMatchObject({ action: "keep", reason: "unmerged", merged: false });
    expect(git(repo, "for-each-ref", "--contains", b.sha, "--format=%(refname)")).toContain(`refs/heads/${b.branch}`);
  });

  test("an unmerged branch is deleted only with the tip the user confirmed; merged into origin/main counts", async () => {
    const origin = join(realpathSync(tempDir("svc-origin-")), "origin.git");
    spawnSync("git", ["clone", "-q", "--bare", repo, origin]);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title: "drop" });
    const wt = thread.worktreePath as string;
    git(wt, "commit", "-q", "--allow-empty", "-m", "one");
    // Checked without a tip: refused, nothing changes.
    const blocked = await svc.previewDeleteThread(thread.id, { force: false, deleteBranch: true });
    expect(blocked.requiresForce).toBe(true);
    expect(blocked.blocked).toContain("not merged");
    await expectCode(svc.deleteThread(thread.id, { force: false, deleteBranch: true }), "branch_unmerged");
    expect(store.getThread(thread.id)).toBeDefined();
    expect(existsSync(wt)).toBe(true);
    // The tip moved after the preview: refused again.
    const seen = (await svc.previewDeleteThread(thread.id, { force: false })).branch?.commit as string;
    git(wt, "commit", "-q", "--allow-empty", "-m", "two");
    await expectCode(
      svc.deleteThread(thread.id, { force: false, deleteBranch: true, branchTip: seen }),
      "branch_unmerged",
    );
    expect(git(repo, "branch", "--list", thread.branch as string)).not.toBe("");

    // Merged on the remote only (origin/main contains the tip, local main is behind): proof enough.
    const { thread: up } = await svc.createThread({ worktree: true, repoPath: repo, title: "up" });
    git(up.worktreePath as string, "commit", "-q", "--allow-empty", "-m", "merged upstream");
    git(up.worktreePath as string, "push", "-q", "origin", "HEAD:main");
    git(repo, "fetch", "-q", "origin");
    const p = await svc.previewDeleteThread(up.id, { force: false });
    expect(p.branch).toMatchObject({ action: "delete", merged: true, aheadBy: 0, defaultChecked: true });
    expect(await svc.deleteThread(up.id, { force: false })).toMatchObject({ branchDeleted: true });
  });

  test("never removes or deletes what ccx did not create (400), and a kept folder keeps its branch (409)", async () => {
    const { thread: plain } = await svc.createThread({ repoPath: repo, worktree: false });
    await expectCode(svc.deleteThread(plain.id, { force: false, removeWorktree: true }), "bad_request");
    await expectCode(svc.deleteThread(plain.id, { force: false, deleteBranch: true }), "bad_request");
    git(repo, "branch", "existing");
    const { thread: chosen } = await svc.createThread({ repoPath: repo, branch: "existing", useExistingBranch: true });
    expect(chosen).toMatchObject({ branch: "existing", ownsWorktree: true });
    expect(chosen.ownsBranch).toBeUndefined();
    const p = await svc.previewDeleteThread(chosen.id, { force: false, deleteBranch: true });
    expect(p.requiresForce).toBe(true);
    expect(p.blocked).toContain("never deleted");
    await expectCode(svc.deleteThread(chosen.id, { force: false, deleteBranch: true }), "bad_request");
    const { thread: own } = await svc.createThread({ worktree: true, repoPath: repo, title: "own" });
    await expectCode(svc.deleteThread(own.id, { force: false, removeWorktree: false, deleteBranch: true }), "conflict");
    // force (legacy) applies to what ccx owns only: the chosen branch survives.
    expect(await svc.deleteThread(chosen.id, { force: true })).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: false,
      branch: { name: "existing", action: "keep", reason: "not_owned", owned: false },
    });
    expect(git(repo, "branch", "--list", "existing")).not.toBe("");
  });

  test("preview of a dirty ccx worktree: kept by default, refused when asked to remove it, removed with force", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    writeFileSync(join(thread.worktreePath as string, "wip.txt"), "x");
    const byDefault = await svc.previewDeleteThread(thread.id, { force: false });
    expect(byDefault).toMatchObject({
      requiresForce: false,
      worktree: { path: thread.worktreePath as string, action: "keep", reason: "dirty", dirtyFiles: 1 },
      branch: { name: thread.branch as string, action: "keep", reason: "worktree_kept" },
      mainRepoTouched: false,
    });
    const soft = await svc.previewDeleteThread(thread.id, { force: false, removeWorktree: true });
    expect(soft).toMatchObject({ requiresForce: true, worktree: { action: "keep", reason: "dirty" } });
    expect(soft.blocked).toContain("uncommitted");
    const hard = await svc.previewDeleteThread(thread.id, { force: true });
    expect(hard).toMatchObject({
      requiresForce: false,
      worktree: { action: "remove" },
      branch: { action: "delete" },
    });
    expect(hard.blocked).toBeUndefined();
    expect(existsSync(join(thread.worktreePath as string, "wip.txt"))).toBe(true); // previews change nothing
    expect(await svc.deleteThread(thread.id, { force: true })).toMatchObject({ worktree: hard.worktree });
  });

  test("project preview matches the project delete: clean worktree removed, dirty one kept, repo untouched", async () => {
    const { project, thread: clean } = await svc.createThread({ worktree: true, repoPath: repo, title: "clean" });
    const { thread: dirty } = await svc.createThread({ worktree: true, repoPath: repo, title: "dirty" });
    const { thread: plain } = await svc.createThread({ repoPath: repo, title: "plain" });
    writeFileSync(join(dirty.worktreePath as string, "wip.txt"), "x");
    const preview = await svc.previewDeleteProject(project.id);
    expect(preview).toMatchObject({
      repoPath: repo,
      mainRepoTouched: false,
      requiresForce: true,
      removedPaths: [clean.worktreePath as string],
      keptPaths: [dirty.worktreePath as string],
      deletedBranches: [clean.branch as string],
    });
    const byId = new Map(preview.threads.map((t) => [t.threadId, t] as const));
    expect(byId.get(dirty.id)?.worktree).toMatchObject({ action: "keep", reason: "dirty" });
    expect(byId.get(plain.id)?.worktree).toMatchObject({ path: repo, action: "keep", reason: "main_repo" });
    expect(byId.get(dirty.id)?.requiresForce).toBe(false); // a project delete keeps work instead of refusing

    const res = await svc.deleteProject(project.id, { force: true });
    expect(res.keptPaths).toEqual(preview.keptPaths);
    expect(res.repoPath).toBe(repo);
    expect(existsSync(join(dirty.worktreePath as string, "wip.txt"))).toBe(true);
    expect(existsSync(clean.worktreePath as string)).toBe(false);
    expect(existsSync(join(repo, "README.md"))).toBe(true);
  });

  test("a worktree shared with a fork is kept until its last thread goes", async () => {
    const { thread: parent } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: parent.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const { thread: fork } = await svc.forkThread(parent.id, {});
    writeFileSync(join(parent.worktreePath as string, "wip.txt"), "x"); // dirty, but not ours to judge yet
    expect(await svc.previewDeleteThread(parent.id, { force: false })).toMatchObject({
      worktree: { action: "keep", reason: "shared", sharedWith: [fork.id] },
      requiresForce: false,
    });
    expect(await svc.deleteThread(parent.id, { force: false })).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
    });
    expect(existsSync(fork.worktreePath as string)).toBe(true);
    expect(store.getThread(fork.id)).toMatchObject({ ownsWorktree: true, ownsBranch: true }); // handed over
    await expectCode(svc.deleteThread(fork.id, { force: false, removeWorktree: true }), "worktree_dirty");
    expect(await svc.deleteThread(fork.id, { force: true })).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: true,
    });
  });

  test("an owned worktree is removed only while it is still a linked worktree; a switched-to branch is not ccx's", async () => {
    // The branch was switched in the worktree: the folder is still ccx's, the branch checked out now is not.
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo, title: "switched" });
    const wt = thread.worktreePath as string;
    git(wt, "checkout", "-q", "-b", "users-own-work");
    const res = await svc.deleteThread(thread.id, { force: true });
    expect(res).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: false,
      branch: { name: "users-own-work", action: "keep", reason: "not_owned", owned: false },
    });
    expect(git(repo, "branch", "--list", "users-own-work")).not.toBe("");
    expect(git(repo, "branch", "--list", thread.branch as string)).not.toBe(""); // not the current one: untouched

    // The folder was replaced by a plain directory (not a worktree of the repo any more): kept.
    const { thread: t2 } = await svc.createThread({ worktree: true, repoPath: repo, title: "replaced" });
    const wt2 = t2.worktreePath as string;
    git(repo, "worktree", "remove", "--force", wt2);
    mkdirSync(wt2);
    writeFileSync(join(wt2, "notes.txt"), "mine");
    expect(await svc.deleteThread(t2.id, { force: true })).toMatchObject({ worktreeRemoved: false });
    expect(existsSync(join(wt2, "notes.txt"))).toBe(true);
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

describe("recovery (D29 lazy placeholders)", () => {
  test("tmux server killed: windows come back dormant (no claude), open releases them once", async () => {
    const { thread: a } = await svc.createThread({ worktree: true, repoPath: repo, title: "a" });
    const { thread: b } = await svc.createThread({ worktree: true, repoPath: repo, title: "b" });
    svc.sessionStarted({ id: "sa", threadId: a.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    svc.setStatus(a.id, "working");
    store.upsertAgent(makeAgent({ id: "toolu_1", threadId: a.id, sessionId: "sa", status: "running" }));
    store.updateThread(b.id, { pinned: true });
    await until(a.id, "fake-claude cwd:");

    killTestServer(socket);
    expect(await tmux.serverRunning()).toBe(false);

    // A fresh daemon process: new service, same store.
    svc = makeService();
    events.length = 0;
    const report = await recovery().reconcile();
    expect(report.windowsRecreated.sort()).toEqual([a.id, b.id].sort());
    expect(report.resumed).toEqual([b.id]);
    expect(report.agentsInterrupted).toBe(1);
    expect(store.getAgent("toolu_1")?.status).toBe("interrupted");
    expect(store.getThread(a.id)?.status).toBe("dormant");

    await until(a.id, "waiting for tab to open");
    expect(await screen(a.id)).not.toContain("fake-claude");
    await until(b.id, "fake-claude args:"); // pinned: released at once (no session yet → new)

    // A second daemon restart with tmux alive keeps the lazy window lazy (no double launch).
    svc = makeService();
    const again = await recovery().reconcile();
    expect(again.windowsRecreated).toEqual([]);
    expect(store.getThread(a.id)?.status).toBe("dormant");

    await svc.openThread(a.id);
    await until(a.id, "fake-claude args: --resume sa");
    expect(store.getThread(a.id)?.status).toBe("idle");
    await svc.openThread(a.id); // already running: nothing happens
    await Bun.sleep(100);
    expect((await screen(a.id)).match(/fake-claude args/g)).toHaveLength(1);
  });

  test("a dormant thread's first prompt starts claude with it; an exited one is respawned", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s9", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    await tmux.killWindow(thread.id);
    await recovery().reconcile();
    expect(store.getThread(thread.id)?.status).toBe("dormant");
    await expectCode(svc.sendPrompt(thread.id, { text: "x", submit: false }), "conflict");
    expect(await svc.sendPrompt(thread.id, { text: "continue please" })).toEqual({ ok: true, delivery: "launched" });
    await until(thread.id, "fake-claude args: --resume s9 continue please");
    expect(store.getThread(thread.id)?.status).toBe("idle");

    // claude exits: the pane stays (remain-on-exit) and open respawns it.
    const paneId = store.getThread(thread.id)?.tmuxPaneId as string;
    await tmux.sendKeysToPane(paneId, ["C-d"]);
    await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === thread.id)?.paneDead);
    await svc.openThread(thread.id);
    await waitFor(async () => ((await screen(thread.id)).match(/fake-claude args: --resume s9/g)?.length ?? 0) >= 2);
  });

  test("a dormant thread's first prompt may be longer than the tmux command line", async () => {
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s8", threadId: thread.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    await tmux.killWindow(thread.id);
    await recovery().reconcile();
    const text = `${"Tiếng Việt ".repeat(1000)} end of the long prompt`;
    const prompts = join(home, "prompts");
    // A launch that fails leaves no prompt file behind.
    const wt = thread.worktreePath as string;
    renameSync(wt, `${wt}-away`);
    await expectCode(svc.sendPrompt(thread.id, { text }), "conflict");
    expect(readdirSync(prompts)).toEqual([]);
    renameSync(`${wt}-away`, wt);
    expect(await svc.sendPrompt(thread.id, { text })).toEqual({ ok: true, delivery: "launched" });
    await until(thread.id, "end of the long prompt");
    expect(readdirSync(prompts)).toEqual([]);
  });

  test("a session quit before its first message (no transcript) is not resumed: open starts a new one", async () => {
    svc = makeService({ sessionExists: async (id) => id !== "empty-1" });
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    await until(thread.id, "fake-claude args:");
    svc.sessionStarted({
      id: "empty-1",
      threadId: thread.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    const paneId = store.getThread(thread.id)?.tmuxPaneId as string;
    await tmux.sendKeysToPane(paneId, ["C-d"]);
    await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === thread.id)?.paneDead);
    await svc.openThread(thread.id);
    await waitFor(async () => ((await screen(thread.id)).match(/fake-claude args:/g)?.length ?? 0) >= 2);
    expect(await screen(thread.id)).not.toContain("--resume empty-1");
  });

  test("a conversation whose transcript Claude Code removed starts over, is no longer resumable, and says why", async () => {
    svc = makeService({ sessionExists: async (id) => id !== "gone-1" });
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    await until(thread.id, "fake-claude args:");
    svc.sessionStarted({
      id: "gone-1",
      threadId: thread.id,
      transcriptPath: "",
      cwd: "",
      startedAt: 1,
      source: "startup",
    });
    store.markSessionHasMessages("gone-1");
    expect(store.getThread(thread.id)?.resumable).toBe(true);
    const paneId = store.getThread(thread.id)?.tmuxPaneId as string;
    await tmux.sendKeysToPane(paneId, ["C-d"]);
    await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === thread.id)?.paneDead);
    events.length = 0;
    await svc.openThread(thread.id);
    await waitFor(async () => ((await screen(thread.id)).match(/fake-claude args:/g)?.length ?? 0) >= 2);
    expect(await screen(thread.id)).not.toContain("--resume gone-1");
    expect(store.getThread(thread.id)).toMatchObject({ resumable: false, canFork: false });
    const updated = events.find((e) => e.type === "thread.updated" && e.threadId === thread.id) as
      | { payload: { thread: { statusNote?: string; resumable?: boolean } } }
      | undefined;
    expect(updated?.payload.thread).toMatchObject({ resumable: false });
    expect(updated?.payload.thread.statusNote).toContain("history");
    // The prompt that starts the new conversation does not take the note away.
    svc.promptSubmitted(thread.id, "start again");
    expect(store.getThread(thread.id)?.statusNote).toContain("history");
  });

  test("orphan windows are reported, never killed", async () => {
    await tmux.ensureSession();
    await tmux.newWindow("stray", repo, {}, ["sleep", "60"]);
    const report = await recovery().reconcile();
    expect(report.orphanWindows).toContain("stray");
    expect(await tmux.hasWindow("stray")).toBe(true);
    await tmux.killWindow("stray");
  });
});

describe("any folder is a project", () => {
  test("a folder without git: claude runs in it, and no worktree is made", async () => {
    const dir = realpathSync(tempDir("svc-plain-"));
    const { project, created } = await svc.createProject({ repoPath: dir });
    expect([created, project.kind, project.repoPath]).toEqual([true, "workspace", dir]);
    const { thread } = await svc.createThread({ projectId: project.id, title: "notes" });
    expect([thread.cwd, thread.worktreePath, thread.branch]).toEqual([dir, undefined, undefined]);
    await expectCode(svc.createThread({ projectId: project.id, title: "wt", worktree: true }), "bad_request");
    await svc.deleteThread(thread.id, { force: false });
    expect(existsSync(dir)).toBe(true);
  });

  test("added again after git init it is a repository; the same project", async () => {
    const dir = realpathSync(tempDir("svc-plain-"));
    const { project } = await svc.createProject({ repoPath: dir });
    git(dir, "init", "-q", "-b", "main");
    const again = await svc.createProject({ repoPath: dir });
    expect([again.created, again.project.id, again.project.kind]).toEqual([false, project.id, "repo"]);
    expect(store.getProject(project.id)?.kind).toBe("repo");
  });

  test("a file, the whole disk, and a repository git cannot read are refused", async () => {
    const dir = realpathSync(tempDir("svc-plain-"));
    writeFileSync(join(dir, "a.txt"), "x");
    await expectCode(svc.createProject({ repoPath: join(dir, "a.txt") }), "bad_request");
    await expectCode(svc.createProject({ repoPath: "/" }), "bad_request");
    writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n");
    await expectCode(svc.createProject({ repoPath: dir }), "bad_request");
  });
});

describe("folder access gate (macOS privacy folders)", () => {
  /** A gate that denies everything under `denied` (what FolderAccess does for a folder the user did not allow). */
  const denyUnder = (denied: string) =>
    setFolderGate({
      mayTouch: (p) => !p.startsWith(denied),
      require: async (p) => {
        if (p.startsWith(denied)) throw new CcxError("unavailable", `ccx is not allowed to access ${denied}`);
      },
    });

  test("a workspace thread in a folder that lost access is refused (503) before tmux is asked for a window", async () => {
    const ws = realpathSync(tempDir("svc-ws-"));
    const child = join(ws, "child");
    mkdirSync(child);
    git(child, "init", "-q", "-b", "main");
    const { project } = await svc.createProject({ repoPath: ws });
    expect(project.kind).toBe("workspace");
    const prev = denyUnder(ws);
    try {
      await expectCode(svc.createThread({ projectId: project.id, title: "ws" }), "unavailable");
      expect(store.listThreads({ projectId: project.id })).toEqual([]);
      // Every window/pane launch goes through the same gate, whoever calls tmux.
      await expectCode(tmux.newWindow("thr_gate", ws, {}, ["sleep", "1"]), "unavailable");
      expect(await tmux.hasWindow("thr_gate")).toBe(false);
    } finally {
      setFolderGate(prev);
    }
  });

  test("recovery makes no placeholder in an inaccessible folder: the thread waits (dormant) until opened", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, title: "away" });
    await tmux.killWindow(thread.id);
    const prev = denyUnder(repo);
    try {
      const report = await recovery().reconcile();
      expect(report.deferred).toEqual([thread.id]);
      expect(report.windowsRecreated).not.toContain(thread.id);
      expect(await tmux.hasWindow(thread.id)).toBe(false);
      expect(store.getThread(thread.id)?.status).toBe("dormant");
      await expectCode(svc.openThread(thread.id), "unavailable");
    } finally {
      setFolderGate(prev);
    }
    // Access granted: opening starts it in its folder.
    await svc.openThread(thread.id);
    await until(thread.id, `fake-claude cwd: ${repo}`);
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
      worktree: true,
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
    const { thread } = await svc.createThread({ worktree: true, repoPath: repo });
    git(thread.worktreePath as string, "commit", "-q", "--allow-empty", "-m", "work");
    // Main checkout detached, no main/master, no origin: defaultBranch() cannot answer.
    git(repo, "checkout", "-q", "--detach");
    git(repo, "branch", "-m", "main", "trunk");
    const p = await svc.previewDeleteThread(thread.id, { force: false });
    expect(p.branch).toMatchObject({ action: "keep", reason: "unmerged", defaultChecked: false });
    expect(p.branch?.merged).toBeUndefined();
    const { thread: t2 } = await svc.createThread({ worktree: true, repoPath: repo, title: "second" });
    expect(await svc.deleteThread(t2.id, { force: false })).toMatchObject({ branchDeleted: false });
    expect(git(repo, "branch", "--list", "second")).not.toBe("");
    expect(await svc.deleteThread(thread.id, { force: true })).toMatchObject({ branchDeleted: true });
  });

  test("fork and delete of the same parent are serialised: a shared worktree is never pulled away", async () => {
    const { thread: parent } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s", threadId: parent.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const deleting = svc.deleteThread(parent.id, { force: false });
    const forking = svc.forkThread(parent.id, {});
    expect(await deleting).toMatchObject({ worktreeRemoved: true });
    await expectCode(forking, "not_found");
    expect(store.listThreads()).toEqual([]);

    const { thread: p2 } = await svc.createThread({ worktree: true, repoPath: repo });
    svc.sessionStarted({ id: "s2", threadId: p2.id, transcriptPath: "", cwd: "", startedAt: 1, source: "startup" });
    const forking2 = svc.forkThread(p2.id, {});
    const deleting2 = svc.deleteThread(p2.id, { force: false });
    const { thread: fork } = await forking2;
    expect(await deleting2).toMatchObject({ worktreeRemoved: false });
    expect(existsSync(fork.worktreePath as string)).toBe(true);
  });
});

describe("project rename and delete", () => {
  test("updateProject renames (single line) and pins; a no-op publishes nothing", async () => {
    const { project } = await svc.createProject({ repoPath: repo, name: "App" });
    events.length = 0;
    const renamed = svc.updateProject(project.id, { name: "  Shop\tfront  " });
    expect(renamed).toMatchObject({ id: project.id, name: "Shop front", repoPath: repo });
    expect(store.getProject(project.id)?.name).toBe("Shop front");
    expect(svc.updateProject(project.id, { name: "Shop front" })).toEqual(renamed);
    expect(svc.updateProject(project.id, { pinned: true }).pinned).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["project.updated", "project.updated"]);
    await expectCode(() => svc.updateProject(project.id, { name: "\u0007 " }), "bad_request");
    await expectCode(() => svc.updateProject("prj_missing", { name: "x" }), "not_found");
    expect(existsSync(repo)).toBe(true);
  });

  test("deleteProject refuses threads without force; with force deletes forks first and keeps unmerged work", async () => {
    const { project, thread: plain } = await svc.createThread({ repoPath: repo, title: "plain" });
    const { thread: wt } = await svc.createThread({ projectId: project.id, title: "wt", worktree: true });
    const worktree = wt.worktreePath as string;
    // Unmerged work in the ccx worktree: must survive a project delete.
    writeFileSync(join(worktree, "work.txt"), "precious");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    store.updateThread(plain.id, { activeSessionId: null });
    const child = store.insertThread({
      ...plain,
      id: "thr_child",
      tmuxWindow: "thr_child",
      kind: "fork",
      parentThreadId: plain.id,
      sessionIds: [],
    });
    await expectCode(svc.deleteProject(project.id, { force: false }), "conflict");
    expect(store.listThreads({ projectId: project.id })).toHaveLength(3);

    events.length = 0;
    const res = await svc.deleteProject(project.id, { force: true });
    expect(res.projectId).toBe(project.id);
    const order = res.threads.map((t) => t.threadId);
    expect(order.indexOf(child.id)).toBeLessThan(order.indexOf(plain.id));
    // Committed but unmerged: the clean folder goes, the branch with the work stays.
    expect(res.threads.find((t) => t.threadId === wt.id)).toMatchObject({
      worktreeRemoved: true,
      branchDeleted: false,
      branch: { name: wt.branch as string, action: "keep", reason: "unmerged", aheadBy: 1 },
    });
    expect(git(repo, "show", `${wt.branch}:work.txt`)).toBe("precious");
    expect(existsSync(join(repo, "README.md"))).toBe(true);
    expect(store.getProject(project.id)).toBeUndefined();
    expect(store.listThreads({ projectId: project.id })).toHaveLength(0);
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "thread.deleted")).toHaveLength(3);
    expect(types.at(-1)).toBe("project.deleted");
    expect(svc.snapshot().projects.find((p) => p.id === project.id)).toBeUndefined();
  });

  test("the state carries statuslines without all of what Claude Code said; the store keeps it", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    store.insertThread(makeThread({ id: "thr_line", projectId: project.id }));
    const raw = { cwd: "/repos/a", context_window: { context_window_size: 1_000_000, used_percentage: 3 } };
    store.upsertStatusline({ threadId: "thr_line", contextPct: 3, raw, updatedAt: 5 });
    expect(svc.snapshot().statuslines).toEqual([
      {
        threadId: "thr_line",
        contextPct: 3,
        raw: { context_window: { context_window_size: 1_000_000 } },
        updatedAt: 5,
      },
    ]);
    expect(store.getStatusline("thr_line")?.raw).toEqual(raw);
  });

  test("deleteProject of an empty project needs no force", async () => {
    const { project } = await svc.createProject({ repoPath: repo });
    expect(await svc.deleteProject(project.id, { force: false })).toEqual({
      projectId: project.id,
      repoPath: repo,
      threads: [],
      keptPaths: [],
    });
    await expectCode(svc.deleteProject(project.id, { force: true }), "not_found");
  });
});

describe("session names follow thread titles (syncSessionTitle)", () => {
  const titled = (over: Partial<ThreadServiceDeps> = {}) =>
    makeService({ sessionTitles: { retryMs: 0 }, claudeProbe: { claudesIn: async () => [] }, ...over });
  const started = (service: DaemonThreadService, threadId: string, id: string, transcriptPath = "") =>
    service.sessionStarted({ id, threadId, transcriptPath, cwd: "", startedAt: 1, source: "startup" });
  /** A transcript last written a minute ago (quiet: no writer). */
  const oldTranscript = (sid: string) => {
    const path = join(tempDir("svc-tx-"), `${sid}.jsonl`);
    writeFileSync(path, `{"type":"user","sessionId":"${sid}"}\n`);
    const past = new Date(Date.now() - 60_000);
    utimesSync(path, past, past);
    return path;
  };

  test("idle claude: a ccx rename types /rename; a new session of a thread the user named starts with --name", async () => {
    const service = titled();
    const { thread } = await service.createThread({ repoPath: repo, title: "named at birth" });
    await until(thread.id, "fake-claude args: --name=named at birth");
    started(service, thread.id, "s-idle");
    service.updateThread(thread.id, { title: "fix cart" });
    await service.syncSessionTitle(thread.id);
    await until(thread.id, "fake-claude got: /rename fix cart");
    service.dispose();
  });

  test("busy claude: nothing is typed; the latest title goes in when the thread is idle again", async () => {
    const service = titled();
    const { thread } = await service.createThread({ repoPath: repo });
    await until(thread.id, "fake-claude args:");
    expect(await screen(thread.id)).not.toContain("--name");
    started(service, thread.id, "s-busy");
    service.setStatus(thread.id, "working");
    service.updateThread(thread.id, { title: "first" });
    service.updateThread(thread.id, { title: "second" });
    await service.syncSessionTitle(thread.id);
    expect(await screen(thread.id)).not.toContain("/rename");
    service.setStatus(thread.id, "idle");
    await until(thread.id, "fake-claude got: /rename second");
    expect(await screen(thread.id)).not.toContain("/rename first");
    service.dispose();
  });

  test("no claude for the session: the name is appended to its transcript, only when nothing writes it", async () => {
    let writers: Awaited<ReturnType<NonNullable<ThreadServiceDeps["claudeProbe"]>["claudesIn"]>> = [
      { pid: 4242, evidence: "args", sessionId: "s-off", args: "claude --resume s-off" },
    ];
    const service = titled({ claudeProbe: { claudesIn: async () => writers } });
    const { thread } = await service.createThread({ repoPath: repo, title: "a" });
    const path = oldTranscript("s-off");
    started(service, thread.id, "s-off", path);
    await tmux.killWindow(thread.id);
    const before = readFileSync(path, "utf8");
    // Another claude writes this session (e.g. in Warp): never touched.
    service.updateThread(thread.id, { title: "offline name" });
    await service.syncSessionTitle(thread.id);
    expect(readFileSync(path, "utf8")).toBe(before);
    // It quit: the next try appends Claude's own two lines.
    writers = [];
    await service.syncSessionTitle(thread.id);
    expect(readFileSync(path, "utf8")).toBe(before + sessionTitleLines("s-off", "offline name"));
    service.dispose();
  });

  test("a name Claude gave the session becomes the thread's (user) title and is not sent back", async () => {
    const service = titled();
    const { thread } = await service.createThread({ repoPath: repo });
    await until(thread.id, "fake-claude args:");
    started(service, thread.id, "s-in");
    events.length = 0;
    service.sessionTitled({
      threadId: thread.id,
      sessionId: "s-in",
      source: "custom-title",
      title: "renamed in claude",
      explicit: true,
      newFile: false,
    });
    expect(store.getThread(thread.id)).toMatchObject({ title: "renamed in claude", titleSource: "user" });
    expect(events.filter((e) => e.type === "thread.updated")).toHaveLength(1);
    await service.syncSessionTitle(thread.id);
    await Bun.sleep(400);
    expect(await screen(thread.id)).not.toContain("/rename");
    service.dispose();
  });

  test("off (no sessionTitles): renames stay in ccx", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, title: "plain" });
    await until(thread.id, "fake-claude args:");
    expect(await screen(thread.id)).not.toContain("--name");
    started(svc, thread.id, "s-plain");
    svc.updateThread(thread.id, { title: "renamed" });
    await svc.syncSessionTitle(thread.id);
    await Bun.sleep(400);
    expect(await screen(thread.id)).not.toContain("/rename");
  });
});
