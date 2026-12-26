import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PERMISSION_EXPIRY_MS, type ThreadStatus, type TranscriptMessage } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import type { BusEvent } from "../interfaces";
import { DaemonPermissionBroker, type TimerApi } from "../permissions/broker";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread, T0 } from "../store/fixtures";
import { PromptInjector } from "../tmux/inject";
import { dialogQuestion, NeedsInputWatcher, seenOf } from "./needs-input";

const DIALOG = [
  "╭──────────────────────────────────────────────────────╮",
  "│ Bash command                                         │",
  "│   pnpm db:migrate --env stg                          │",
  "│ Do you want to proceed?                              │",
  "│ ❯ 1. Yes                                             │",
  "│   2. No, and tell Claude what to do differently (esc) │",
  "╰──────────────────────────────────────────────────────╯",
].join("\n");
const PROMPT = ["  ⎿  Interrupted · What should Claude do instead?", "", "─".repeat(40), "❯ ", "─".repeat(40)].join(
  "\n",
);
const BUSY = ["✶ Ideating… (3s · ↓ 120 tokens · esc to interrupt)", "", "─".repeat(40), "❯ ", "─".repeat(40)].join(
  "\n",
);

let clock: ManualClock;
let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let broker: DaemonPermissionBroker;
let watcher: NeedsInputWatcher;
let screen: string;
const noTimers: TimerApi = { set: () => 0, clear: () => undefined };

const threads = {
  finished: [] as string[],
  /** The errors of turns reported as failed. */
  failed: [] as string[],
  turnFinished: (id: string, reply: string, _at: number, failed?: boolean) => {
    threads.finished.push(id);
    if (failed) threads.failed.push(reply);
  },
  setStatus(id: string, status: ThreadStatus) {
    const before = store.getThread(id);
    const t = store.updateThread(id, { status });
    if (before && before.status !== status) {
      bus.publish("thread.status", { threadId: id, status, previousStatus: before.status }, id);
    }
    return t;
  },
};

beforeEach(() => {
  clock = new ManualClock(T0);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  bus.subscribe((e) => events.push(e));
  store.insertProject(makeProject());
  store.insertThread(makeThread({ id: "thr_a", status: "working", tmuxPaneId: "%1" }));
  broker = new DaemonPermissionBroker({ store, bus, clock, threads, timers: noTimers });
  screen = DIALOG;
  watcher = new NeedsInputWatcher({
    store,
    bus,
    threads,
    tmux: { capturePane: async () => screen },
    permissions: broker,
    clock,
    intervalMs: 0,
  });
  watcher.start();
});

afterEach(async () => {
  await watcher.stop();
  broker.dispose();
  store.close();
});

const request = () =>
  broker.create({
    threadId: "thr_a",
    sessionId: "s1",
    toolName: "Bash",
    toolInput: { command: "pnpm db:migrate --env stg" },
  });
const thread = () => store.getThread("thr_a");
/** Let sampleSoon (scheduled by a bus event) run. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await watcher.check();
};

describe("screen classification", () => {
  test("prompt, busy, dialog and the dialog's question", () => {
    expect(seenOf(DIALOG)).toBe("dialog");
    expect(seenOf(PROMPT)).toBe("prompt");
    expect(seenOf(BUSY)).toBe("busy");
    expect(seenOf("loading")).toBe("other");
    // The terminal shows one of its agents: whether Claude itself is done is not on screen.
    const agents = (main: string, agent: string) =>
      [PROMPT, "", `  ${main} main`, `  ${agent} general-purpose  Tests`].join("\n");
    expect([seenOf(agents("⏺", "◯")), seenOf(agents("◯", "⏺"))]).toEqual(["prompt", "other"]);
    expect(dialogQuestion(DIALOG)).toBe("Do you want to proceed?");
  });
});

describe("needs_input watcher", () => {
  test("Esc on the permission dialog: Claude at its prompt → card cancelled, idle, prompts accepted", async () => {
    const p = request();
    const hook = broker.awaitOutcome(p.id);
    expect(thread()?.status).toBe("needs_input");
    await watcher.check(); // dialog with an answerable card: nothing to do
    expect(thread()?.pendingInput).toBeUndefined();

    screen = PROMPT; // Esc: no hook fires, the dialog is gone
    await watcher.check();
    expect(thread()?.status).toBe("needs_input"); // one sample is not enough
    await watcher.check();
    expect(thread()?.status).toBe("idle");
    expect(store.getPermission(p.id)).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
    expect((await hook).output).toEqual({});
    expect(watcher.watching).toEqual([]);

    // The prompt gate no longer refuses (no 409 for needs_input / a pending permission).
    const pasted: string[] = [];
    const inject = new PromptInjector({
      tmux: {
        capturePane: async () => "❯ ",
        pasteBracketed: async (_pane: string, text: string) => {
          pasted.push(text);
        },
        sendKeysToPane: async () => undefined,
      },
      settleMs: 0,
    });
    const res = await inject.inject(
      { threadId: "thr_a", paneId: "%1", status: thread()?.status ?? "idle", permissionPending: false },
      { text: "try again" },
    );
    expect(res.ok).toBe(true);
    expect(pasted).toEqual(["try again"]);
  });

  test("answered in the terminal: the call's result in the transcript takes its card away, and only its card", async () => {
    const base = { uuid: "u", sessionId: "s1", ts: T0 };
    const use = (toolUseId: string, name: string, input: Record<string, unknown>) =>
      ({ ...base, kind: "tool_use", toolUseId, name, input }) as TranscriptMessage;
    const result = (toolUseId: string) =>
      ({ ...base, kind: "tool_result", toolUseId, content: "ok", isError: false }) as TranscriptMessage;
    const append = (...messages: TranscriptMessage[]) =>
      bus.publish("transcript.appended", { threadId: "thr_a", sessionId: "s1", messages }, "thr_a");
    const ask = (toolName: string, toolInput: Record<string, unknown>) =>
      broker.create({ threadId: "thr_a", sessionId: "s1", toolName, toolInput });
    const long = "x".repeat(5000);
    // The transcript has the input as Claude wrote it, cut where it is long; the hook the defaults too.
    append(
      use("t1", "Edit", { file_path: "/a", old_string: "1", new_string: `${long.slice(0, 2000)}…` }),
      use("t2", "Edit", { file_path: "/b", old_string: "1", new_string: "2" }),
      use("t3", "AskUserQuestion", { questions: [{ question: "Q?", options: [{ label: "A" }] }] }),
      use("t4", "Read", { file_path: "/a" }),
    );
    const a = ask("Edit", { file_path: "/a", old_string: "1", new_string: long, replace_all: false });
    const b = ask("Edit", { file_path: "/b", old_string: "1", new_string: "2", replace_all: false });
    const q = ask("AskUserQuestion", {
      questions: [{ question: "Q?", options: [{ label: "A" }], multiSelect: false }],
    });
    const open = () =>
      store
        .listPermissions({ threadId: "thr_a", status: ["pending"] })
        .map((p) => p.id)
        .sort();
    append(result("t4"), result("t_unknown"));
    expect(open()).toEqual([a.id, b.id, q.id].sort());
    append(result("t2"));
    expect(open()).toEqual([a.id, q.id].sort());
    expect(store.getPermission(b.id)).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
    append(result("t1"));
    expect(thread()?.status).toBe("needs_input");
    append(result("t3"));
    expect(open()).toEqual([]);
    expect(thread()?.status).toBe("working");
  });

  test("an expired request with the dialog still up: needs_input with a terminal-only pendingInput", async () => {
    const p = request();
    clock.advance(PERMISSION_EXPIRY_MS + 1);
    broker.expireDue(clock.now());
    await settle();
    expect(store.getPermission(p.id)?.status).toBe("expired");
    const t = thread();
    expect(t?.status).toBe("needs_input");
    expect(t?.pendingInput).toEqual({
      kind: "terminal",
      text: "Bash: pnpm db:migrate --env stg",
      toolName: "Bash",
      since: clock.now(),
    });
    expect(events.some((e) => e.type === "thread.updated" && e.payload.thread.pendingInput?.kind === "terminal")).toBe(
      true,
    );

    // Answered in the TUI (Yes): the tool runs → working, the note goes.
    screen = BUSY;
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("working");
    expect(thread()?.pendingInput).toBeUndefined();
  });

  test("an expired request whose dialog was dismissed: idle", async () => {
    request();
    screen = PROMPT;
    clock.advance(PERMISSION_EXPIRY_MS + 1);
    broker.expireDue(clock.now());
    await settle();
    await watcher.check();
    expect(thread()?.status).toBe("idle");
    expect(thread()?.pendingInput).toBeUndefined();
  });

  test("hook disconnect (No / Esc killed the hook) then no PostToolUse or Stop: idle from the screen", async () => {
    const p = request();
    broker.cancel(p.id, "hook_disconnected");
    expect(thread()?.status).toBe("working"); // the broker assumes the tool runs
    screen = PROMPT;
    await settle();
    await watcher.check();
    expect(thread()?.status).toBe("idle");
  });

  test("a hook disconnect while the tool really runs leaves the thread working", async () => {
    const p = request();
    broker.cancel(p.id, "hook_disconnected");
    screen = BUSY;
    await settle();
    await watcher.check();
    expect(thread()?.status).toBe("working");
    expect(thread()?.pendingInput).toBeUndefined();
  });

  test("several threads: one capture for all; a pane that vanished does not hold up the others", async () => {
    store.insertThread(makeThread({ id: "thr_b", status: "working", tmuxPaneId: "%2" }));
    const batches: string[][] = [];
    const single: string[] = [];
    let gone = false;
    const many = new NeedsInputWatcher({
      store,
      bus,
      threads,
      tmux: {
        capturePane: async (pane) => {
          single.push(pane);
          if (gone && pane === "%2") throw new Error("no pane");
          return screen;
        },
        capturePanes: async (panes, opts) => {
          expect(opts).toEqual({ ansi: true });
          batches.push([...panes]);
          if (gone) throw new Error("no pane");
          return new Map(panes.map((p) => [p, screen]));
        },
      },
      clock,
      intervalMs: 0,
    });
    many.start();
    threads.setStatus("thr_a", "needs_input");
    threads.setStatus("thr_b", "needs_input");
    await many.check();
    expect(batches).toEqual([["%1", "%2"]]);
    expect(single).toEqual([]);
    expect(store.getThread("thr_b")?.pendingInput?.text).toBe("Do you want to proceed?");
    gone = true;
    screen = PROMPT;
    await many.check();
    await many.check();
    expect(thread()?.status).toBe("idle");
    expect(store.getThread("thr_b")?.status).toBe("needs_input");
    await many.stop();
  });

  test("needs_input without any request (Notification backup): the dialog's question, cleared on leaving", async () => {
    threads.setStatus("thr_a", "needs_input");
    await watcher.check();
    expect(thread()?.pendingInput).toMatchObject({ kind: "terminal", text: "Do you want to proceed?" });
    // A real card arrives: apps can answer it, the note goes.
    request();
    expect(thread()?.pendingInput).toBeUndefined();
    threads.setStatus("thr_a", "needs_input");
    store.updateThread("thr_a", { pendingInput: { kind: "terminal", text: "x", since: 1 } });
    threads.setStatus("thr_a", "working");
    expect(thread()?.pendingInput).toBeUndefined();
  });
});

describe("turns whose end no hook tells", () => {
  test("interrupted: at its prompt twice → idle; resumed with a queued prompt → stays working", async () => {
    screen = PROMPT;
    watcher.recheck("thr_a");
    await watcher.check();
    expect(thread()?.status).toBe("working");
    await watcher.check();
    expect(thread()?.status).toBe("idle");
    expect(watcher.watching).toEqual([]);

    threads.setStatus("thr_a", "working");
    screen = BUSY;
    watcher.recheck("thr_a");
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("working");
    expect(watcher.watching).toEqual([]);
  });

  test("the previous turn's Stop came after the next prompt: still busy → working again", async () => {
    threads.setStatus("thr_a", "idle");
    screen = BUSY;
    await watcher.check();
    expect(thread()?.status).toBe("idle"); // an idle thread is not watched
    watcher.recheck("thr_a");
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("working");
  });

  test("after a Stop: busy with the queued prompt → working all along, also with a draft in the box", async () => {
    screen = BUSY.replace(" · esc to interrupt", "").replace("❯ ", "❯ next idea");
    expect(watcher.recheck("thr_a", { ended: true })).toBe(true);
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("working");
    expect(events.filter((e) => e.type === "thread.status")).toEqual([]);
  });

  test("a draft in the box hides the footer: a reply being written is not the end, a screen that rests is", async () => {
    const reply = (n: number) => [`⏺ Line ${n}.`, "", "─".repeat(40), "❯ next idea", "─".repeat(40)].join("\n");
    watcher.recheck("thr_a", { ended: true });
    for (let n = 0; n < 3; n++) {
      screen = reply(n);
      await watcher.check();
    }
    expect(thread()?.status).toBe("working");
    expect(watcher.watching).toEqual([]);
    watcher.recheck("thr_a", { ended: true });
    for (let n = 0; n < 3; n++) await watcher.check();
    expect(thread()?.status).toBe("idle");
  });

  test("a daemon that starts: an idle thread whose turn began meanwhile works, one at its prompt stays", async () => {
    threads.setStatus("thr_a", "idle");
    store.insertThread(makeThread({ id: "thr_tab", kind: "terminal", status: "idle", tmuxPaneId: "%2" }));
    await watcher.stop();
    const start = async () => {
      watcher.start();
      expect(watcher.watching).toEqual(["thr_a"]); // a tab without claude shows nothing of claude's
      await watcher.check();
      await watcher.check();
      expect(watcher.watching).toEqual([]);
      await watcher.stop();
      return thread()?.status;
    };
    screen = PROMPT;
    expect(await start()).toBe("idle");
    screen = BUSY;
    expect(await start()).toBe("working");
  });

  test("a turn that ended without a Stop is reported as finished; an interrupted one, or after a Stop, is not", async () => {
    const DONE = ["✻ Brewed for 3s · done 10:00 AM", "", "─".repeat(40), "❯ ", "─".repeat(40)].join("\n");
    const run = async (shown: string, ended: boolean) => {
      threads.setStatus("thr_a", "working");
      threads.finished = [];
      screen = shown;
      watcher.recheck("thr_a", { ended });
      await watcher.check();
      await watcher.check();
      expect(thread()?.status).toBe("idle");
      return threads.finished;
    };
    expect(await run(DONE, false)).toEqual(["thr_a"]);
    expect(await run(DONE, true)).toEqual([]);
    expect(await run(PROMPT, false)).toEqual([]);
  });

  test("a turn that an API error or a usage limit ended is reported as failed, with the error's words", async () => {
    const LIMIT = "You've hit your limit · resets 3pm";
    const said = (...messages: object[]) =>
      bus.publish("transcript.appended", { threadId: "thr_a", sessionId: "s1", messages } as never, "thr_a");
    const error = { kind: "system", subtype: "api_error", uuid: "e", sessionId: "s1", text: LIMIT };
    const reset = () => {
      threads.setStatus("thr_a", "working");
      threads.finished = [];
      threads.failed = [];
    };
    const settle = async () => {
      await watcher.check();
      await watcher.check();
      return thread()?.status;
    };

    // No Stop comes: the error starts the check, and the screen at rest confirms it.
    reset();
    screen = PROMPT;
    said({ ...error, ts: clock.now() });
    expect(await settle()).toBe("idle");
    expect(threads.failed).toEqual([LIMIT]);
    expect(threads.finished).toEqual(["thr_a"]);

    // Claude tries again after the error: nothing failed.
    reset();
    screen = BUSY;
    said({ ...error, ts: clock.now() });
    expect(await settle()).toBe("working");
    screen = PROMPT;
    watcher.recheck("thr_a");
    expect(await settle()).toBe("idle");
    expect(threads.failed).toEqual([]);

    // The user's own interrupt after it is no error.
    reset();
    said(
      { ...error, ts: clock.now() },
      { kind: "user", uuid: "u", sessionId: "s1", ts: clock.now(), text: "[Request interrupted by user]" },
    );
    expect(await settle()).toBe("idle");
    expect(threads.finished).toEqual([]);

    // Neither is an old error, nor one of an agent.
    reset();
    said({ ...error, ts: T0 - 3_600_000 });
    bus.publish(
      "transcript.appended",
      { threadId: "thr_a", sessionId: "s1", agentId: "a1", messages: [{ ...error, ts: clock.now() }] } as never,
      "thr_a",
    );
    watcher.recheck("thr_a");
    expect(await settle()).toBe("idle");
    expect(threads.failed).toEqual([]);

    // The screen was read before the transcript: the error that comes right after still counts, a late one does not.
    reset();
    watcher.recheck("thr_a");
    expect(await settle()).toBe("idle");
    said({ ...error, ts: clock.now() });
    expect(threads.failed).toEqual([LIMIT]);
    reset();
    watcher.recheck("thr_a");
    expect(await settle()).toBe("idle");
    clock.advance(6_000);
    said({ ...error, ts: clock.now() });
    expect(threads.failed).toEqual([]);
  });

  test("after a Stop: a screen that never tells means idle", async () => {
    screen = "a menu";
    watcher.recheck("thr_a", { ended: true });
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("working");
    clock.advance(6_000);
    await watcher.check();
    expect(thread()?.status).toBe("idle");
    expect(watcher.watching).toEqual([]);
  });

  test("a second trigger does not start the count again", async () => {
    await watcher.stop();
    watcher = new NeedsInputWatcher({
      store,
      bus,
      threads,
      tmux: { capturePane: async () => screen },
      clock,
      intervalMs: 60_000,
      recheckDelaysMs: [5, 60],
    });
    watcher.start();
    screen = PROMPT;
    watcher.recheck("thr_a");
    await Bun.sleep(30);
    expect(watcher.recheck("thr_a")).toBe(true);
    await Bun.sleep(60);
    expect(thread()?.status).toBe("idle");
  });

  test("no pane, no answer", () => {
    store.updateThread("thr_a", { tmuxPaneId: null });
    expect(watcher.recheck("thr_a", { ended: true })).toBe(false);
  });

  test("Claude's own line about an interruption starts the check, an old one does not", async () => {
    screen = PROMPT;
    const appended = (ts: number) =>
      bus.publish(
        "transcript.appended",
        {
          threadId: "thr_a",
          sessionId: "s1",
          messages: [{ kind: "user", uuid: "u", sessionId: "s1", ts, text: "[Request interrupted by user]" }],
        },
        "thr_a",
      );
    appended(T0 - 3_600_000);
    expect(watcher.watching).toEqual([]);
    appended(clock.now());
    await watcher.check();
    await watcher.check();
    expect(thread()?.status).toBe("idle");
  });
});
