import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HookEventName, HookIngestResponse, Statusline, Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import type { BusEvent } from "../interfaces";
import { MemoryAuditLog } from "../permissions/audit";
import { DaemonPermissionBroker, type TimerApi } from "../permissions/broker";
import { RecordingPusher } from "../permissions/push";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread, T0 } from "../store/fixtures";
import { tempDir } from "../testing";
import { DaemonThreadService } from "../threads";
import { DaemonHookIngest, type HookIngestServiceDeps } from "./ingest";

const FIXTURES = join(import.meta.dir, "../../../../fixtures/poc");

let clock: ManualClock;
let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let audit: MemoryAuditLog;
let pusher: RecordingPusher;
let broker: DaemonPermissionBroker;
let ingest: DaemonHookIngest;
let root: string;
let exportsDir: string;
let tracked: { sid: string; hint: unknown }[];

const noTimers: TimerApi = { set: () => 0, clear() {} };

function setup(over: Partial<HookIngestServiceDeps> = {}) {
  clock = new ManualClock(T0);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  bus.subscribe((e) => events.push(e));
  const ids = createIdProvider();
  const threads = new DaemonThreadService({
    store,
    tmux: {} as never,
    worktrees: {} as never,
    bus,
    ids,
    clock,
    launch: { claudeBin: "claude", daemonUrl: "http://127.0.0.1:1", home: "/tmp" },
  });
  audit = new MemoryAuditLog();
  pusher = new RecordingPusher();
  broker = new DaemonPermissionBroker({ store, bus, clock, threads, audit, pusher, timers: noTimers });
  root = tempDir("hooks-");
  exportsDir = join(root, "exports");
  tracked = [];
  ingest = new DaemonHookIngest({
    store,
    bus,
    threads,
    clock,
    ids,
    exportsDir,
    permissions: broker,
    audit,
    pusher,
    rateLimit: false,
    tailer: { track: (sid, hint) => tracked.push({ sid, hint }) },
    ...over,
  });
  store.insertProject(makeProject({ repoPath: "/repos/prj_a" }));
  store.insertThread(makeThread({ id: "thr_a", worktreePath: "/repos/prj_a/wt-a", tmuxPaneId: "%7" }));
  store.insertThread(makeThread({ id: "thr_b", worktreePath: "/repos/prj_a/wt-b" }));
}

beforeEach(() => setup());
afterEach(async () => {
  await ingest.whenIdle();
  broker.dispose();
  store.close();
});

type Extra = { threadId?: string; tmuxPane?: string; claudePid?: number; signal?: AbortSignal };

function hook(
  event: HookEventName,
  payload: Record<string, unknown> = {},
  extra: Extra = {},
): Promise<HookIngestResponse> {
  const { signal, ...rest } = extra;
  const req = { hookEvent: event, payload: { session_id: "s1", ...payload }, threadId: "thr_a", ...rest };
  if (rest.threadId === undefined && "threadId" in extra) delete (req as { threadId?: string }).threadId;
  return ingest.ingest(req, { receivedAt: clock.now(), ...(signal ? { signal } : {}) });
}

function unmanagedHook(
  event: HookEventName,
  payload: Record<string, unknown> = {},
  extra: Omit<Extra, "threadId"> = {},
) {
  return ingest.ingest({ hookEvent: event, payload: { session_id: "u1", ...payload }, ...extra });
}

const thread = (id = "thr_a"): Thread => store.getThread(id) as Thread;

async function expectCcx(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe(code as CcxError["code"]);
    return;
  }
  throw new Error(`expected CcxError(${code})`);
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("validation (0002 D14)", () => {
  test("allowlist, object payload, session id, header shapes", async () => {
    await expectCcx(
      ingest.ingest({ hookEvent: "Bogus" as HookEventName, payload: {}, threadId: "thr_a" }),
      "not_found",
    );
    await expectCcx(ingest.ingest({ hookEvent: "Stop", payload: [] as never, threadId: "thr_a" }), "bad_request");
    await expectCcx(ingest.ingest({ hookEvent: "Stop", payload: {}, threadId: "thr_a" }), "bad_request");
    await expectCcx(hook("Stop", { session_id: "../etc" }), "bad_request");
    await expectCcx(hook("Stop", {}, { threadId: "a b" }), "bad_request");
    await expectCcx(hook("Stop", {}, { tmuxPane: "7" }), "bad_request");
    await expectCcx(hook("Stop", {}, { claudePid: 1 }), "bad_request");
    await expectCcx(hook("Stop", {}, { threadId: "thr_nope" }), "not_found");
  });

  test("PermissionRequest fails safe: bad session id or unknown thread → {} at once", async () => {
    expect(await hook("PermissionRequest", { session_id: 5, tool_name: "Bash", tool_input: {} })).toEqual({
      ok: true,
      hookOutput: {},
    });
    expect(await hook("PermissionRequest", { tool_name: "Bash", tool_input: {} }, { threadId: "thr_nope" })).toEqual({
      ok: true,
      hookOutput: {},
    });
    expect(store.listPermissions()).toEqual([]);
  });

  test("rate limit per thread → 429 rate_limited", async () => {
    await ingest.whenIdle();
    setup({ rateLimit: { capacity: 3, refillPerSec: 1 } });
    for (let i = 0; i < 3; i++) await hook("PreCompact");
    await expectCcx(hook("PreCompact"), "rate_limited");
    // other threads have their own bucket
    await hook("PreCompact", { session_id: "s2" }, { threadId: "thr_b" });
    clock.advance(1000);
    await hook("PreCompact");
  });
});

describe("SessionStart (D9, D2, D4, Q2)", () => {
  test("startup registers the session, makes it active, idle; transcript_path only if the file exists", async () => {
    const real = join(root, "s1.jsonl");
    writeFileSync(real, "");
    store.updateThread("thr_a", { status: "dormant", awaitingTrust: true, exitCode: 3 });
    await hook("SessionStart", { source: "startup", cwd: "/repos/prj_a/wt-a", transcript_path: real });
    expect(store.getSession("s1")).toMatchObject({
      threadId: "thr_a",
      source: "startup",
      transcriptPath: real,
      cwd: "/repos/prj_a/wt-a",
    });
    const t = thread();
    expect(t).toMatchObject({ activeSessionId: "s1", sessionIds: ["s1"], status: "idle" });
    expect(t.awaitingTrust).toBeUndefined();
    expect(t.exitCode).toBeUndefined();
    expect(tracked.at(-1)).toEqual({
      sid: "s1",
      hint: { threadId: "thr_a", cwd: "/repos/prj_a/wt-a", transcriptPath: real },
    });
  });

  test("resume never trusts SessionStart.transcript_path; a later hook's real path is stored (D2)", async () => {
    const real = join(root, "s1.jsonl");
    writeFileSync(real, "");
    await hook("SessionStart", { source: "resume", cwd: "/repos/prj_a/wt-a", transcript_path: real });
    expect(store.getSession("s1")?.transcriptPath).toBe("");
    await hook("UserPromptSubmit", { prompt: "hi", transcript_path: join(root, "missing", "s1.jsonl") });
    expect(store.getSession("s1")?.transcriptPath).toBe("");
    await hook("UserPromptSubmit", { prompt: "hi", transcript_path: join(root, "other.jsonl") });
    expect(store.getSession("s1")?.transcriptPath).toBe("");
    await hook("UserPromptSubmit", { prompt: "hi", transcript_path: real });
    expect(store.getSession("s1")?.transcriptPath).toBe(real);
    expect(events.some((e) => e.type === "session.updated")).toBe(true);
    expect(tracked.at(-1)?.hint).toMatchObject({ transcriptPath: real });
  });

  test("resume keeps the original source; clear starts a new active session with parent `clear`", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("SessionStart", { source: "resume" });
    expect(store.getSession("s1")?.source).toBe("startup");
    await hook("SessionEnd", { reason: "clear" });
    expect(thread().status).toBe("idle"); // not exited: /clear keeps the process
    clock.advance(10);
    await hook("SessionStart", { session_id: "s2", source: "clear" });
    expect(store.getSession("s2")).toMatchObject({ source: "clear", parentSessionId: "s1", parentVia: "clear" });
    expect(thread()).toMatchObject({ activeSessionId: "s2", sessionIds: ["s1", "s2"] });
  });

  test("compact keeps the session id and source", async () => {
    await hook("SessionStart", { source: "startup" });
    const n = events.length;
    await hook("SessionStart", { source: "compact" });
    expect(store.getSession("s1")?.source).toBe("startup");
    expect(thread().sessionIds).toEqual(["s1"]);
    expect(events.length).toBe(n);
  });

  test("fork with the preassigned id confirms the app/MCP fork (D4)", async () => {
    store.insertThread(makeThread({ id: "thr_f", kind: "fork", parentThreadId: "thr_a", pendingSessionId: "f1" }));
    await hook("SessionStart", { session_id: "f1", source: "fork" }, { threadId: "thr_f" });
    expect(thread("thr_f")).toMatchObject({ activeSessionId: "f1", sessionIds: ["f1"] });
    expect(thread("thr_f").pendingSessionId).toBeUndefined();
    expect(store.getSession("f1")?.source).toBe("fork");
  });

  test("fork with an unknown id is TUI /branch: the thread follows, the old session becomes an exited sibling (Q2)", async () => {
    store.insertThread(makeThread({ id: "thr_p" }));
    store.updateThread("thr_a", { parentThreadId: "thr_p" });
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("SessionEnd", { reason: "resume" });
    expect(thread().status).toBe("working");
    clock.advance(5);
    await hook("SessionStart", { session_id: "b1", source: "fork" });
    const t = thread();
    expect(t).toMatchObject({ activeSessionId: "b1", sessionIds: ["b1"], status: "idle" });
    expect(store.getSession("b1")).toMatchObject({ parentSessionId: "s1", parentVia: "branch", source: "fork" });
    const sibling = store.listThreads({ parentThreadId: "thr_p" }).find((x) => x.id !== "thr_a") as Thread;
    expect(sibling).toMatchObject({
      kind: "fork",
      status: "exited",
      activeSessionId: "s1",
      sessionIds: ["s1"],
      worktreePath: t.worktreePath,
      tmuxWindow: sibling.id,
    });
    expect(sibling.title).toContain("(before /branch)");
    expect(events.some((e) => e.type === "thread.created" && e.payload.thread.id === sibling.id)).toBe(true);
  });

  test("S9: SessionStart(resume) from another thread moves the session (audited)", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("SessionStart", { source: "resume" }, { threadId: "thr_b" });
    expect(store.getSession("s1")?.threadId).toBe("thr_b");
    expect(thread("thr_b").activeSessionId).toBe("s1");
    expect(thread("thr_a").activeSessionId).toBeUndefined();
    expect(audit.entries.find((e) => e.kind === "session.moved")).toMatchObject({
      sessionId: "s1",
      fromThreadId: "thr_a",
      threadId: "thr_b",
    });
  });

  test("S9: any other event claiming a bound session for another thread → 409, audited", async () => {
    await hook("SessionStart", { source: "startup" });
    await expectCcx(hook("Stop", {}, { threadId: "thr_b" }), "conflict");
    await expectCcx(hook("SessionStart", { source: "startup" }, { threadId: "thr_b" }), "conflict");
    expect(store.getSession("s1")?.threadId).toBe("thr_a");
    expect(audit.kinds().filter((k) => k === "hook.rejected")).toHaveLength(2);
  });
});

describe("thread mapping fallbacks (D8)", () => {
  test("bound session, then TMUX_PANE, then the claude PID", async () => {
    await hook("SessionStart", { source: "startup" }, { claudePid: 4242 });
    // bound session without CCX_THREAD_ID
    await hook("UserPromptSubmit", { prompt: "x" }, { threadId: undefined });
    expect(thread().status).toBe("working");
    // /clear: new id, unbound → pane
    await hook("SessionStart", { session_id: "s2", source: "clear" }, { threadId: undefined, tmuxPane: "%7" });
    expect(thread().activeSessionId).toBe("s2");
    // another new id, no pane → pid learned above
    await hook("SessionStart", { session_id: "s3", source: "clear" }, { threadId: undefined, claudePid: 4242 });
    expect(thread().activeSessionId).toBe("s3");
  });
});

describe("unmanaged sessions (principle 4, Q6)", () => {
  test("no thread id → an unmanaged thread of the project containing cwd; never a permission card", async () => {
    await unmanagedHook("SessionStart", { source: "startup", cwd: "/repos/prj_a/sub" });
    const u = store.getThread(store.getSession("u1")?.threadId as string) as Thread;
    expect(u).toMatchObject({
      unmanaged: true,
      tmuxWindow: "",
      projectId: "prj_a",
      activeSessionId: "u1",
      status: "idle",
    });
    expect(u.title).toBe("Terminal session u1");
    await unmanagedHook("UserPromptSubmit", { prompt: "hello" });
    expect(store.getThread(u.id)?.status).toBe("working");
    // PermissionRequest: no record, {} at once, even when the session is bound
    expect(await unmanagedHook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } })).toEqual({
      ok: true,
      hookOutput: {},
    });
    expect(await unmanagedHook("PermissionRequest", { session_id: "zz", tool_name: "Bash", tool_input: {} })).toEqual({
      ok: true,
      hookOutput: {},
    });
    expect(store.listPermissions()).toEqual([]);
    expect(pusher.calls).toEqual([]);
    // Notification backup: shown as needs_input, but no push for unmanaged threads
    await unmanagedHook("Notification", { notification_type: "permission_prompt" });
    expect(store.getThread(u.id)?.status).toBe("needs_input");
    expect(pusher.calls).toEqual([]);
    // statusline session_name becomes the title
    await unmanagedHook("Statusline", { session_name: "fix the cart" });
    expect(store.getThread(u.id)?.title).toBe("fix the cart");
  });

  test("sessions outside every registered project are ignored", async () => {
    expect(await unmanagedHook("SessionStart", { source: "startup", cwd: "/elsewhere" })).toEqual({ ok: true });
    expect(store.listThreads()).toHaveLength(2);
  });

  test("an unmanaged guess yields to a later CCX_THREAD_ID binding (S9)", async () => {
    await unmanagedHook("UserPromptSubmit", { prompt: "x", cwd: "/repos/prj_a/wt-a" });
    const uid = store.getSession("u1")?.threadId as string;
    expect(store.getThread(uid)?.unmanaged).toBe(true);
    await hook("Stop", { session_id: "u1" });
    expect(store.getSession("u1")?.threadId).toBe("thr_a");
    expect(store.getThread(uid)).toBeUndefined();
    expect(events.some((e) => e.type === "thread.deleted" && e.payload.threadId === uid)).toBe(true);
    expect(audit.kinds()).toContain("session.moved");
  });
});

describe("status (ADR 0001 §3.4, Q4, Q8)", () => {
  test("prompt → working, Stop → idle, SessionEnd → exited (not for /clear or /branch)", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    expect(thread().status).toBe("working");
    await hook("Stop", { last_assistant_message: "" });
    expect(thread().status).toBe("idle");
    await hook("SessionEnd", { reason: "prompt_input_exit" });
    expect(thread().status).toBe("exited");
    expect(store.getSession("s1")).toMatchObject({ endReason: "prompt_input_exit", endedAt: T0 });
  });

  test("a Stop after a prompt sent mid-turn: the screen tells whether Claude goes on", async () => {
    const asked: [string, unknown][] = [];
    let hasScreen = true;
    setup({ recheckTurn: (id, opts) => asked.push([id, opts]) > 0 && hasScreen });
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "first" });
    await hook("Stop");
    expect(thread().status).toBe("idle"); // nothing queued: no doubt
    expect(asked).toEqual([]);

    await hook("UserPromptSubmit", { prompt: "first" });
    clock.advance(60_000);
    await hook("UserPromptSubmit", { prompt: "second" }); // queued now, read after the Stop
    clock.advance(60_000);
    await hook("Stop");
    expect(thread().status).toBe("working");
    expect(asked).toEqual([["thr_a", { ended: true }]]);
    await hook("Stop");
    expect(thread().status).toBe("idle");

    hasScreen = false;
    await hook("UserPromptSubmit", { prompt: "first" });
    await hook("UserPromptSubmit", { prompt: "second" });
    await hook("Stop");
    expect(thread().status).toBe("idle");
  });

  test("a daemon started in the middle of a turn: its Stop is in doubt, a prompt may have been queued before", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "first" });
    const asked: string[] = [];
    // biome-ignore lint/complexity/useLiteralKeys: private.
    ingest = new DaemonHookIngest({ ...ingest["deps"], recheckTurn: (id) => asked.push(id) > 0 });
    await hook("Stop");
    expect([thread().status, asked]).toEqual(["working", ["thr_a"]]);
    await hook("Stop");
    expect(thread().status).toBe("idle");
  });

  test("/compact: working until it is done; in the middle of a turn it changes nothing", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("PreCompact", { trigger: "manual" });
    expect(thread().status).toBe("working");
    await hook("PostCompact", { trigger: "manual" });
    expect(thread().status).toBe("idle");

    await hook("UserPromptSubmit", { prompt: "first" });
    await hook("PreCompact", { trigger: "auto" });
    await hook("PostCompact", { trigger: "auto" });
    expect(thread().status).toBe("working");
  });

  test("a Stop with an assistant message reports a completed turn (sign-in proof); an empty one does not", async () => {
    const turns: string[] = [];
    setup({ onTurnCompleted: (id) => turns.push(id) });
    await hook("SessionStart", { source: "startup" });
    await hook("Stop", { last_assistant_message: "" });
    expect(turns).toEqual([]);
    await hook("Stop", { last_assistant_message: "Done." });
    expect(turns).toEqual(["thr_a"]);
  });

  test("StopFailure: the turn is over and told as failed with Claude Code's words; an interrupt is no failure", async () => {
    const failed: string[] = [];
    setup({ onTurnFailed: (id, text) => failed.push(`${id}: ${text}`) });
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("StopFailure", { error: "rate_limit", last_assistant_message: "You've hit your limit · resets 3pm" });
    expect(thread().status).toBe("idle");
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("StopFailure", { error: "server_error" });
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("StopFailure", { error: "user_interrupt" });
    expect(thread().status).toBe("idle");
    expect(failed).toEqual(["thr_a: You've hit your limit · resets 3pm", "thr_a: server error"]);
  });

  test("what ended: SessionEnd records claude (with its reason); the next SessionStart clears it", async () => {
    await hook("SessionStart", { source: "startup" });
    expect(thread()).toMatchObject({ resumable: false, canFork: false });
    expect(thread().lastExit).toBeUndefined();
    store.updateThread("thr_a", { statusNote: "running e2e tests" });
    await hook("SessionEnd", { reason: "prompt_input_exit" });
    expect(thread().lastExit).toEqual({ what: "claude", at: T0, reason: "prompt_input_exit" });
    expect(thread().statusNote).toBeUndefined(); // the note went with the claude that wrote it
    // A resumed conversation has a transcript, so it has messages.
    await hook("SessionStart", { source: "resume" });
    expect(thread().lastExit).toBeUndefined();
    expect(thread()).toMatchObject({ resumable: true, canFork: true });
  });

  test("the first real prompt titles a placeholder thread; synthetic prompts never do", async () => {
    store.updateThread("thr_a", { title: "New thread", titleSource: "default" });
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "<task-notification>\n<task-id>b1</task-id>\n</task-notification>" });
    expect(thread().title).toBe("New thread");
    await hook("UserPromptSubmit", { prompt: "Make the build green again" });
    expect(thread()).toMatchObject({ title: "Make the build green again", titleSource: "prompt" });
  });

  test("synthetic prompts (task-notification) only start a turn from idle", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", {
      prompt: "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    });
    expect(thread().status).toBe("working");
    store.updateThread("thr_a", { status: "needs_input" });
    await hook("UserPromptSubmit", { prompt: '<agent-message from="a1">hi</agent-message>' });
    expect(thread().status).toBe("needs_input");
  });

  test("done is user-set: idle/exited never overwrite it; new activity does", async () => {
    await hook("SessionStart", { source: "startup" });
    store.updateThread("thr_a", { status: "done" });
    await hook("Stop", {});
    await hook("SessionEnd", { reason: "other" });
    expect(thread().status).toBe("done");
    await hook("UserPromptSubmit", { prompt: "more" });
    expect(thread().status).toBe("working");
  });

  test("Notification: permission_prompt is a backup (push only without a card); idle_prompt → idle", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("Notification", { notification_type: "permission_prompt" });
    expect(thread().status).toBe("needs_input");
    expect(pusher.calls).toEqual([{ kind: "needs_input", id: "thr_a" }]);
    await hook("Notification", { notification_type: "idle_prompt" });
    expect(thread().status).toBe("idle");
    // with a pending card: no backup push, and idle_prompt does not clear it
    const waiting = hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" } });
    await hook("Notification", { notification_type: "permission_prompt" });
    await hook("Notification", { notification_type: "idle_prompt" });
    expect(thread().status).toBe("needs_input");
    expect(pusher.calls.filter((c) => c.kind === "needs_input")).toHaveLength(1);
    await hook("Stop", {});
    await waiting;
  });

  test("Notification: an MCP elicitation dialog needs input; an unknown type changes nothing", async () => {
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    await hook("Notification", { notification_type: "something_new" });
    expect(thread().status).toBe("working");
    await hook("Notification", { notification_type: "elicitation_dialog" });
    expect(thread().status).toBe("needs_input");
    await hook("PostToolUse", { tool_name: "mcp__x__ask", tool_input: {} });
    expect(thread().status).toBe("working");
    // Not a turn: an idle thread stays idle.
    await hook("Stop", {});
    await hook("Notification", { notification_type: "elicitation_dialog" });
    expect(thread().status).toBe("idle");
  });

  test("a request the user's setting answers: yes at once, no card, the thread works on", async () => {
    const asked: unknown[] = [];
    setup({ allowsUnasked: (t, r) => asked.push([t.id, r.toolName, r.permissionMode]) > 0 });
    await hook("SessionStart", { source: "startup" });
    await hook("UserPromptSubmit", { prompt: "go" });
    const payload = { tool_name: "Bash", tool_input: { command: "rm -rf x" }, permission_mode: "bypassPermissions" };
    expect((await hook("PermissionRequest", payload)).hookOutput).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    expect(asked).toEqual([["thr_a", "Bash", "bypassPermissions"]]);
    expect(store.listPermissions()).toEqual([]);
    expect(thread().status).toBe("working");
  });

  test("permission_mode is recorded on the thread (D18)", async () => {
    await hook("UserPromptSubmit", { prompt: "x", permission_mode: "auto" });
    expect(thread().permissionMode).toBe("auto");
    await hook("UserPromptSubmit", { prompt: "x", permission_mode: "bad mode!" });
    expect(thread().permissionMode).toBe("auto");
  });
});

describe("PermissionRequest long-poll (D12–D17, S2)", () => {
  const BASH = { command: "touch x.txt", description: "Create empty file x.txt" };
  const fixture = () => JSON.parse(readFileSync(join(FIXTURES, "permission-request.bash.json"), "utf8"));

  async function pending() {
    for (let i = 0; i < 10 && store.listPermissions({ status: ["pending"] }).length === 0; i++) await tick();
    const [p] = store.listPermissions({ status: ["pending"] });
    if (!p) throw new Error("no pending permission");
    return p;
  }

  test("phone allows: the hook gets the D13 allow JSON; status needs_input → working", async () => {
    await hook("PreToolUse", { tool_name: "Bash", tool_input: BASH, tool_use_id: "toolu_1" });
    const res = hook("PermissionRequest", { ...fixture(), session_id: "s1" });
    const p = await pending();
    expect(p).toMatchObject({ toolUseId: "toolu_1", permissionMode: "default", summary: "Bash: touch x.txt" });
    expect(thread().status).toBe("needs_input");
    expect(pusher.calls).toEqual([{ kind: "requested", id: p.id }]);
    broker.decide(p.id, { decision: "allow", threadId: "thr_a", inputDigest: p.inputDigest }, "remote");
    expect(await res).toEqual({
      ok: true,
      permissionId: p.id,
      hookOutput: { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } },
    });
    expect(thread().status).toBe("working");
  });

  test("terminal No/Esc: the hook disconnects → cancelled, {}; the phone then gets 410", async () => {
    const ac = new AbortController();
    const res = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH }, { signal: ac.signal });
    const p = await pending();
    ac.abort();
    expect((await res).hookOutput).toEqual({});
    expect(store.getPermission(p.id)).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
    expect(() => broker.decide(p.id, { decision: "allow", threadId: "thr_a", inputDigest: p.inputDigest })).toThrow();
    expect(thread().status).toBe("working");
  });

  test("terminal Yes: the matching PostToolUse cancels the card; the hook gets {}", async () => {
    const res = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    const p = await pending();
    await hook("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "other" },
      tool_use_id: "t0",
      tool_response: {},
    });
    expect(store.getPermission(p.id)?.status).toBe("pending");
    await hook("PostToolUse", { tool_name: "Bash", tool_input: BASH, tool_use_id: "t1", tool_response: {} });
    expect((await res).hookOutput).toEqual({});
    expect(store.getPermission(p.id)?.status).toBe("cancelled");
    expect(thread().status).toBe("working");
  });

  test("Stop and a real prompt cancel; a synthetic prompt and a subagent's PreToolUse do not", async () => {
    const res = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    const p = await pending();
    await hook("UserPromptSubmit", {
      prompt: "<task-notification>\n<task-id>b9</task-id>\n<status>completed</status>\n</task-notification>",
    });
    await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "t2", agent_id: "a1" });
    expect(store.getPermission(p.id)?.status).toBe("pending");
    expect(thread().status).toBe("needs_input");
    await hook("Stop", {});
    expect((await res).hookOutput).toEqual({});
    expect(thread().status).toBe("idle");

    const res2 = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    const p2 = await pending();
    await hook("UserPromptSubmit", { prompt: "never mind" });
    expect((await res2).hookOutput).toEqual({});
    expect(store.getPermission(p2.id)?.status).toBe("cancelled");
  });

  test("a later PreToolUse of the main agent cancels; a late PreToolUse for the same call does not but fills toolUseId", async () => {
    const res = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    const p = await pending();
    await hook("PreToolUse", { tool_name: "Bash", tool_input: BASH, tool_use_id: "toolu_late" });
    expect(store.getPermission(p.id)).toMatchObject({ status: "pending", toolUseId: "toolu_late" });
    await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "next" }, tool_use_id: "toolu_next" });
    expect((await res).hookOutput).toEqual({});
    expect(store.getPermission(p.id)?.status).toBe("cancelled");
  });

  test("SessionEnd cancels the card", async () => {
    const res = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    const p = await pending();
    await hook("SessionEnd", { reason: "other" });
    expect((await res).hookOutput).toEqual({});
    expect(store.getPermission(p.id)).toMatchObject({ status: "cancelled", decidedBy: "daemon" });
  });

  test("without a broker, or past the pending cap, the hook gets {} at once", async () => {
    await ingest.whenIdle();
    setup({ permissions: undefined });
    expect(await hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH })).toEqual({
      ok: true,
      hookOutput: {},
    });
    expect(thread().status).toBe("needs_input");
    await ingest.whenIdle();
    setup({ maxPendingPerThread: 1 });
    const first = hook("PermissionRequest", { tool_name: "Bash", tool_input: BASH });
    await pending();
    expect(await hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "2" } })).toEqual({
      ok: true,
      hookOutput: {},
    });
    await hook("Stop", {});
    await first;
  });

  test("malformed tool fields → 400 (the hook prints nothing)", async () => {
    await expectCcx(hook("PermissionRequest", { tool_name: "Bash", tool_input: "ls" }), "bad_request");
  });
});

describe("agent rows from hooks (D19–D21, Q3)", () => {
  function replay(file: string) {
    const lines = readFileSync(join(FIXTURES, "subagents", file), "utf8")
      .trim()
      .split("\n");
    return lines.map((l) => JSON.parse(l) as { argv_event: HookEventName; payload: Record<string, unknown> });
  }

  test("TUI run: async agents, background shells, notifications, reconciliation, SessionEnd", async () => {
    for (const { argv_event, payload } of replay("hooks-tui-mode.jsonl")) {
      clock.advance(10);
      await hook(argv_event, payload);
    }
    await ingest.whenIdle();
    const rows = Object.fromEntries(store.listAgents({ threadId: "thr_a" }).map((a) => [a.id, a]));
    expect(rows.toolu_01B4TCd7m8To3cZ9gzn33dEu).toMatchObject({
      kind: "subagent",
      label: "pong check",
      agentId: "a9587675ec40dfc47",
      agentType: "general-purpose",
      status: "done",
    });
    expect(rows.toolu_01B4TCd7m8To3cZ9gzn33dEu?.turnEndedAt).toBeNumber();
    expect(rows.toolu_01B4TCd7m8To3cZ9gzn33dEu?.transcriptPath).toEndWith(
      "/7ee60c2a-9067-4f78-a207-177e212fa875/subagents/agent-a9587675ec40dfc47.jsonl",
    );
    expect(rows.toolu_01Mk5B8jGJnhjqZx5QVCksdy).toMatchObject({
      kind: "shell",
      backgroundTaskId: "b5aff5u91",
      status: "done",
      exitCode: 0,
    });
    expect(rows.toolu_01PqmiRDnqzC3YW7W5P4Sf4j).toMatchObject({ agentId: "a65026210d500866b", status: "done" });
    expect(rows.toolu_01FB4CoVKXTE6ENaaFXehrn2).toMatchObject({ agentId: "a9b984f68af18e15e", status: "done" });
    // still running at SessionEnd → interrupted (D21)
    expect(rows.toolu_01JxdDaqbZ3ezMGE9ggzmzSv).toMatchObject({ backgroundTaskId: "b7r7gfusd", status: "interrupted" });
    expect(rows.toolu_01DpEgVyM6QeQGMJtkEwaDzp).toMatchObject({
      backgroundTaskId: "bixglsn35",
      parentAgentId: "a9b984f68af18e15e",
      status: "interrupted",
    });
    // foreground Bash calls and SubagentHandback are not agent rows
    expect(Object.keys(rows)).toHaveLength(6);
    expect(thread().status).toBe("exited");
    // every Stop with a message was exported (worktree missing → $CCX_HOME fallback)
    expect(readdirSync(join(exportsDir, "prj_a", "thr_a"))).toHaveLength(7);
  });

  test("foreground agents close on PostToolUse completed; SubagentStop never closes", async () => {
    const events = replay("hooks-foreground-mode.jsonl");
    for (const { argv_event, payload } of events.slice(0, 4)) await hook(argv_event, payload); // … SubagentStart
    expect(store.getAgent("toolu_017bk4FTVadVtzoTJoD3EFej")).toMatchObject({
      status: "running",
      agentId: "a887638d3e6a096e8",
    });
    for (const { argv_event, payload } of events.slice(4)) await hook(argv_event, payload);
    expect(store.getAgent("toolu_017bk4FTVadVtzoTJoD3EFej")?.status).toBe("done");
    expect(store.listAgents()).toHaveLength(1);
  });

  test("SubagentStop only marks the turn ended; a later SubagentStart reopens", async () => {
    await hook("PreToolUse", {
      tool_name: "Agent",
      tool_use_id: "tu1",
      tool_input: { description: "explore", subagent_type: "x" },
    });
    await hook("PostToolUse", {
      tool_name: "Agent",
      tool_use_id: "tu1",
      tool_input: {},
      tool_response: { status: "async_launched", agentId: "ag1" },
    });
    await hook("SubagentStop", {
      agent_id: "ag1",
      agent_type: "x",
      background_tasks: [{ id: "ag1", type: "subagent", status: "running" }],
    });
    expect(store.getAgent("tu1")).toMatchObject({ status: "running" });
    expect(store.getAgent("tu1")?.turnEndedAt).toBeNumber();
    await hook("UserPromptSubmit", {
      prompt:
        "<task-notification>\n<task-id>ag1</task-id>\n<tool-use-id>tu1</tool-use-id>\n<status>completed</status>\n<summary>ok</summary>\n</task-notification>",
    });
    expect(store.getAgent("tu1")).toMatchObject({ status: "done", summary: "ok" });
    await hook("SubagentStart", { agent_id: "ag1", agent_type: "x" });
    expect(store.getAgent("tu1")?.status).toBe("running");
    expect(store.getAgent("tu1")?.endedAt).toBeUndefined();
    // internal helper agents (agent_type "") are ignored
    await hook("SubagentStop", { agent_id: "ag1", agent_type: "", background_tasks: [] });
    expect(store.getAgent("tu1")?.status).toBe("running");
  });
});

describe("Stop exports (SPEC §4.2, 0002 D21 / C20)", () => {
  function gitRepo(): string {
    const dir = tempDir("repo-");
    expect(spawnSync("git", ["init", "-q", dir]).status).toBe(0);
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    spawnSync("git", ["-C", dir, "add", "."]);
    spawnSync("git", ["-C", dir, "commit", "-qm", "init"]);
    return dir;
  }

  test("into <worktree>/.ccx/exports/<thread>/<ts>.md, git-ignored through info/exclude, .gitignore untouched", async () => {
    const repo = gitRepo();
    store.updateThread("thr_a", { worktreePath: repo });
    await hook("Stop", { last_assistant_message: "All done.\n\n- item" });
    await ingest.whenIdle();
    const dir = join(repo, ".ccx", "exports", "thr_a");
    const files = readdirSync(dir);
    expect(files).toEqual(["2023-11-14T22-13-20-000Z.md"]);
    expect(readFileSync(join(dir, files[0] as string), "utf8")).toBe("All done.\n\n- item\n");
    expect(statSync(join(dir, files[0] as string)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.ccx/\n");
    expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules\n");
    expect(spawnSync("git", ["-C", repo, "status", "--porcelain"]).stdout.toString()).toBe("");
    // same ms → a second file, exclude line not duplicated
    await hook("Stop", { last_assistant_message: "again" });
    await ingest.whenIdle();
    expect(readdirSync(dir)).toHaveLength(2);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8").match(/\/\.ccx\//g)).toHaveLength(1);
  });

  test("a linked worktree uses the common dir's info/exclude", async () => {
    const repo = gitRepo();
    const wt = join(tempDir("wt-"), "w");
    expect(spawnSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "ccx/x", wt]).status).toBe(0);
    store.updateThread("thr_a", { worktreePath: wt });
    await hook("Stop", { last_assistant_message: "from worktree" });
    await ingest.whenIdle();
    expect(readdirSync(join(wt, ".ccx", "exports", "thr_a"))).toHaveLength(1);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.ccx/");
    expect(spawnSync("git", ["-C", wt, "status", "--porcelain"]).stdout.toString()).toBe("");
  });

  test("read-only exclude or no git repo → $CCX_HOME/exports/<project>/<thread>", async () => {
    const repo = gitRepo();
    const exclude = join(repo, ".git", "info", "exclude");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(exclude, "");
    chmodSync(exclude, 0o444);
    store.updateThread("thr_a", { worktreePath: repo });
    await hook("Stop", { last_assistant_message: "ro" });
    await ingest.whenIdle();
    expect(existsSync(join(repo, ".ccx"))).toBe(false);
    expect(readdirSync(join(exportsDir, "prj_a", "thr_a"))).toHaveLength(1);

    const plain = tempDir("plain-");
    store.updateThread("thr_b", { worktreePath: plain });
    await hook("Stop", { session_id: "s2", last_assistant_message: "plain" }, { threadId: "thr_b" });
    await ingest.whenIdle();
    expect(existsSync(join(plain, ".ccx"))).toBe(false);
    expect(readdirSync(join(exportsDir, "prj_a", "thr_b"))).toHaveLength(1);
  });

  test("unmanaged threads never write into the user's repo; empty messages are skipped", async () => {
    const repo = gitRepo();
    store.updateProject("prj_a", {});
    store.insertProject(makeProject({ id: "prj_r", repoPath: repo }));
    await unmanagedHook("Stop", { cwd: repo, last_assistant_message: "hello" });
    await unmanagedHook("Stop", { cwd: repo, last_assistant_message: "   " });
    await ingest.whenIdle();
    expect(existsSync(join(repo, ".ccx"))).toBe(false);
    const uid = store.getSession("u1")?.threadId as string;
    expect(readdirSync(join(exportsDir, "prj_r", uid))).toHaveLength(1);
  });
});

describe("statusline (D35)", () => {
  test("parses optional fields and keeps the last rate limits", async () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES, "statusline-stdin.json"), "utf8"));
    await hook("Statusline", { ...raw, session_id: "s1" });
    expect(store.getStatusline("thr_a")).toMatchObject({
      model: "Haiku 5.5",
      costUsd: 0.0086,
      contextPct: 14,
      contextTokens: 55707,
      limit5hPct: 79,
      limit7dPct: 10,
      updatedAt: T0,
      raw: { cwd: raw.cwd },
    });
    // The event carries the figures, not all of what Claude Code said.
    const [event] = events.filter((e) => e.type === "statusline");
    expect(event?.payload.statusline).toEqual({
      ...(store.getStatusline("thr_a") as Statusline),
      raw: { context_window: { context_window_size: raw.context_window.context_window_size } },
    });
    clock.advance(1000);
    await hook("Statusline", { session_id: "s1", cost: { total_cost_usd: 0.02 } });
    expect(store.getStatusline("thr_a")).toMatchObject({ costUsd: 0.02, limit5hPct: 79, limit7dPct: 10 });
    expect(store.getStatusline("thr_a")?.model).toBeUndefined();
    expect(events.filter((e) => e.type === "statusline")).toHaveLength(2);
  });

  test("a sample that only repeats is held; new figures go out at once; the last sample is never lost", async () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES, "statusline-stdin.json"), "utf8"));
    const sample = (ms: number, over: Record<string, unknown> = {}) => {
      clock.set(T0 + ms);
      // Claude Code's durations differ in every sample.
      const cost = { ...raw.cost, total_duration_ms: 59_893 + ms, total_api_duration_ms: 4149 + ms };
      return hook("Statusline", { ...raw, cost, session_id: "s1", ...over });
    };
    const sent = () => events.flatMap((e) => (e.type === "statusline" ? [e.payload.statusline.updatedAt - T0] : []));
    for (let ms = 0; ms < 10_000; ms += 300) await sample(ms);
    expect(sent()).toEqual([0]);
    await sample(10_200);
    expect(sent()).toEqual([0, 10_200]); // not older than ten seconds while samples come
    await sample(10_500);
    await sample(10_800, { context_window: { ...raw.context_window, used_percentage: 15 } });
    expect(sent()).toEqual([0, 10_200, 10_800]);
    expect(store.getStatusline("thr_a")).toMatchObject({ contextPct: 15, updatedAt: T0 + 10_800 });
    // Rate limits kept from before still count as the same figures.
    const { rate_limits: _limits, ...bare } = { ...raw, session_id: "s1" };
    clock.set(T0 + 11_000);
    await hook("Statusline", bare);
    await hook("Statusline", bare);
    expect(sent()).toEqual([0, 10_200, 10_800, 11_000]);
    clock.set(T0 + 12_000);
    await hook("Statusline", bare);
    store.deleteThread("thr_b");
    ingest.close();
    expect(sent()).toEqual([0, 10_200, 10_800, 11_000, 12_000]);
    expect(store.getStatusline("thr_a")).toMatchObject({ limit5hPct: 79, updatedAt: T0 + 12_000 });
    ingest.close();
    expect(sent()).toHaveLength(5);
  });

  test("a held sample of a deleted thread is dropped", async () => {
    await hook("Statusline", { session_id: "s1", model: "m" });
    await hook("Statusline", { session_id: "s1", model: "m" });
    store.deleteThread("thr_a");
    ingest.close();
    expect(events.filter((e) => e.type === "statusline")).toHaveLength(1);
  });

  test("API / Bedrock / GLM backends (no rate_limits, no cost, null usage): stored and published without NaN", async () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES, "statusline-stdin.api-backend.json"), "utf8"));
    await hook("Statusline", { ...raw, session_id: "s1" });
    const stored = store.getStatusline("thr_a");
    expect(stored).toMatchObject({ model: "example-backend-model", contextTokens: 0 });
    for (const key of ["costUsd", "contextPct", "limit5hPct", "limit7dPct"] as const) {
      expect(stored?.[key]).toBeUndefined();
    }
    const sent = JSON.stringify(events.filter((e) => e.type === "statusline"));
    expect(sent).not.toMatch(/NaN|Infinity|null,"updatedAt"/);
    expect(JSON.stringify(store.snapshot(0).statuslines)).not.toContain("NaN");
  });
});

describe("live text (MessageDisplay)", () => {
  const line = { message_id: "m1", turn_id: "t1", index: 0, final: true, delta: "Hi\n" };
  const partials = () => events.filter((e) => e.type === "transcript.partial");

  test("goes to the thread the session belongs to and leaves its status alone", async () => {
    await hook("SessionStart", { source: "startup", cwd: "/repos/prj_a/wt-a" });
    const before = thread();
    await hook("MessageDisplay", line);
    expect(partials().map((e) => e.payload)).toEqual([
      { threadId: "thr_a", sessionId: "s1", messageId: "m1", part: 0, text: "Hi\n", final: true },
    ]);
    expect(thread()).toEqual(before);
  });

  test("a reply is sent whole to a client that connects only while its turn is on", async () => {
    await hook("SessionStart", { source: "startup", cwd: "/repos/prj_a/wt-a" });
    await hook("UserPromptSubmit", { prompt: "hi" });
    await hook("MessageDisplay", { ...line, final: false });
    expect(ingest.liveReplies().map((p) => [p.messageId, p.text, p.whole])).toEqual([["m1", "Hi\n", true]]);
    // Interrupted: no Stop comes.
    store.updateThread("thr_a", { status: "idle" });
    expect(ingest.liveReplies()).toEqual([]);
    // The next turn starts with tools: the reply that was cut off is not being written again.
    await hook("UserPromptSubmit", { prompt: "do it differently" });
    expect(thread()?.status).toBe("working");
    expect(ingest.liveReplies()).toEqual([]);
    // A message sent while Claude writes does not cut its reply off.
    await hook("MessageDisplay", { ...line, message_id: "m2", final: false });
    await hook("UserPromptSubmit", { prompt: "and this" });
    expect(ingest.liveReplies().map((p) => p.messageId)).toEqual(["m2"]);
    ingest.close();
  });

  test("of a session nobody knows is dropped, and adopts no thread", async () => {
    await hook("MessageDisplay", line);
    await unmanagedHook("MessageDisplay", { ...line, cwd: "/elsewhere" });
    expect(partials()).toEqual([]);
    expect(store.listThreads()).toHaveLength(2);
  });
});

describe("a thread of another agent", () => {
  const codex = (event: HookEventName, payload: Record<string, unknown> = {}) =>
    ingest.ingest(
      { hookEvent: event, threadId: "thr_a", payload: { session_id: "c1", ...payload } },
      { receivedAt: clock.now(), agent: "codex" },
    );

  test("bugs 10 and 11: Claude's hooks change nothing there: a late goodbye, a `claude -p` that inherits the thread", async () => {
    await hook("SessionStart", { source: "startup" });
    store.updateThread("thr_a", { agent: "codex" });
    await codex("SessionStart", { source: "startup" });
    await codex("UserPromptSubmit", { prompt: "work" });
    const before = thread();
    expect(before).toMatchObject({ status: "working", activeSessionId: "c1" });
    expect(store.getSession("c1")?.agent).toBe("codex");
    const seen = events.length;
    expect(await hook("SessionEnd", { reason: "other" })).toEqual({ ok: true, hookOutput: {} });
    await hook("SessionStart", { session_id: "p1", source: "startup" });
    await hook("UserPromptSubmit", { session_id: "p1", prompt: "from the shell" });
    await hook("Stop", { session_id: "p1", last_assistant_message: "done" });
    const ask = { session_id: "p1", tool_name: "Bash", tool_input: { command: "ls" } };
    expect(await hook("PermissionRequest", ask)).toEqual({ ok: true, hookOutput: {} });
    expect(events.length).toBe(seen);
    expect(thread()).toEqual(before);
    expect(store.getSession("p1")).toBeUndefined();
  });

  test("nor does another agent's word change a thread of Claude", async () => {
    await codex("UserPromptSubmit", { prompt: "x" });
    expect(thread().status).toBe("idle");
    expect(events).toEqual([]);
  });

  test("what the daemon reads of an agent itself is never too much", async () => {
    setup({ rateLimit: { capacity: 1, refillPerSec: 0 } });
    store.updateThread("thr_a", { agent: "codex" });
    await codex("SessionStart", { source: "startup" });
    for (let i = 0; i < 5; i++) await codex("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
    await codex("UserPromptSubmit", { prompt: "x" });
    await codex("Stop");
    expect(thread().status).toBe("idle");
  });

  test("a fork in its terminal leaves the old conversation in a thread of the same agent", async () => {
    store.updateThread("thr_a", { agent: "codex" });
    await codex("SessionStart", { source: "startup" });
    await codex("SessionEnd", { reason: "resume" });
    await codex("SessionStart", { session_id: "c2", source: "fork" });
    const old = store.listThreads().find((t) => t.activeSessionId === "c1");
    expect(old).toMatchObject({ agent: "codex", status: "exited" });
    expect(thread().activeSessionId).toBe("c2");
  });
});
