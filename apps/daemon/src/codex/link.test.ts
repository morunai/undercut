/** What a link makes of what Codex says, and what it sends: the real ingest and store, a stand-in for the server. */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ThreadStatus } from "@ccx/protocol";
import { type FakeCodexServer, fakeCodexServer } from "../../test/fixtures/fake-codex-server";
import { systemClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { DaemonHookIngest } from "../hooks/ingest";
import { createIdProvider } from "../ids";
import { createStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import { tempDir } from "../testing";
import { DaemonThreadService } from "../threads";
import { NeedsInputWatcher } from "../threads/needs-input";
import { waitUntil } from "../tmux/testkit";
import { CodexHistory } from "./history";
import { CodexLink, type LinkActivity } from "./link";

const ID = "thr_a";
const TIMES = {
  question: 60,
  waiting: 40,
  over: 60,
  check: 150,
  retry: 20,
  retryMax: 60,
  lost: 300,
  ready: 400,
  stop: 400,
  arrival: 400,
  listed: 200,
};

const running: (() => void)[] = [];
afterEach(() => {
  for (const stop of running.splice(0)) stop();
});

function setup(opts: { status?: ThreadStatus; server?: FakeCodexServer } = {}) {
  const home = tempDir("link-");
  const socket = join(home, "s.sock");
  const server = opts.server ?? fakeCodexServer(socket);
  const store = createStore({ path: ":memory:", clock: systemClock });
  const bus = new InMemoryEventBus({ clock: systemClock });
  const statuses: ThreadStatus[] = [];
  bus.on("thread.status", (e) => void statuses.push(e.payload.status));
  store.insertProject(makeProject({ repoPath: home }));
  store.insertThread(
    makeThread({
      id: ID,
      agent: "codex",
      cwd: home,
      title: "New thread",
      titleSource: "default",
      status: opts.status ?? "idle",
    }),
  );
  const ids = createIdProvider();
  const launch = { claudeBin: "claude", daemonUrl: "u", home };
  const threads = new DaemonThreadService({
    store,
    tmux: {} as never,
    worktrees: {} as never,
    bus,
    ids,
    clock: systemClock,
    launch,
  });
  const replies: string[] = [];
  const failures: string[] = [];
  const hooks = new DaemonHookIngest({
    store,
    bus,
    threads,
    clock: systemClock,
    ids,
    exportsDir: home,
    onTurnFailed: (_id, text) => void failures.push(text),
    exporter: { export: async (_thread, message) => void replies.push(message) },
  });
  // In the daemon it looks after `pendingInput` too, and must leave Codex's screen alone.
  const watcher = new NeedsInputWatcher({
    store,
    bus,
    threads,
    clock: systemClock,
    tmux: { capturePane: () => Promise.reject(new Error("the screen of a Codex was read")) },
    log: (_m, err) => {
      throw err;
    },
  });
  watcher.start();
  const activity: (LinkActivity | undefined)[] = [];
  const window = { open: true };
  const make = (since = Date.now()) => {
    const link = new CodexLink({
      threadId: ID,
      socket,
      since,
      open: () => window.open,
      terminal: async () => true,
      ccxHome: home,
      store,
      threads,
      hooks,
      bus,
      clock: systemClock,
      activity: (_id, a) => void activity.push(a),
      times: TIMES,
    });
    link.start();
    running.push(() => link.close());
    return link;
  };
  running.push(() => {
    void watcher.stop();
    server.stop();
  });
  const now = () => store.getThread(ID) as NonNullable<ReturnType<typeof store.getThread>>;
  /** Lines of the conversation's file: what was said by whom. */
  const file = async (session = now().activeSessionId as string) => {
    const f = Bun.file(new CodexHistory(home, session, "").path);
    if (!(await f.exists())) return [];
    const lines = (await f.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    return lines.map((l) => {
      const c = l.message?.content;
      return `${l.type}: ${typeof c === "string" ? c : (c?.[0]?.text ?? c?.[0]?.name ?? c?.[0]?.content ?? l.content ?? l.aiTitle ?? l.subtype)}`;
    });
  };
  return { home, socket, server, store, bus, statuses, replies, failures, activity, window, make, now, file };
}

const idle = (s: ReturnType<typeof setup>) => waitUntil(() => s.now().status === "idle" && s.statuses.length > 0);

describe("following", () => {
  test("a conversation without a message is the thread's; its first turn is followed from the start", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    expect(s.store.getSession(id)).toMatchObject({ agent: "codex", source: "startup" });
    expect(s.now().resumable).toBeFalsy();
    s.server.begin(id, "fix the login");
    await waitUntil(() => s.statuses.at(-1) === "working");
    expect(s.now().title).toBe("fix the login");
    s.server.item(id, { type: "agentMessage", text: "Fixed." });
    s.server.end(id);
    await idle(s);
    expect(s.replies).toEqual(["Fixed."]);
    expect(await s.file()).toEqual(["user: fix the login", "assistant: Fixed."]);
    expect(s.activity.at(-1)).toMatchObject({ state: "done" });
  });

  test("a turn whose first message is not there yet when it is joined: that message is still its prompt", async () => {
    for (const later of [30, TIMES.listed * 2]) {
      const s = setup();
      const { id } = s.server.open();
      s.make();
      await waitUntil(() => s.now().activeSessionId === id);
      (s.server.threads.get(id) as { preview: string }).preview = "fix the login";
      s.server.begin(id);
      await Bun.sleep(later);
      s.server.user(id, "fix the login");
      await waitUntil(() => s.now().title === "fix the login");
      s.server.end(id);
      await idle(s);
      expect(s.statuses).toEqual(["working", "idle"]);
    }
  });

  test("a turn that was over before the link was there is told, but none from before this Codex was started", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.server.begin(id, "quick");
    s.server.item(id, { type: "agentMessage", text: "Done already." });
    s.server.end(id);
    s.make();
    await idle(s);
    expect(s.statuses).toEqual(["working", "idle"]);
    expect(s.replies).toEqual(["Done already."]);

    const old = setup();
    old.server.open({ id, createdAt: 1 });
    old.server.begin(id, "long ago");
    old.server.end(id);
    old.make(Date.now() + 60_000);
    await waitUntil(async () => old.now().activeSessionId === id && (await old.file()).length === 1);
    expect(old.statuses).toEqual([]);
    expect(old.store.getSession(id)?.source).toBe("resume");
  });

  test("bug 2: hidden conversations and agents change nothing", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    s.server.begin(id, "slow work");
    await waitUntil(() => s.now().status === "working");
    for (const other of [{ ephemeral: true }, { parentThreadId: id }]) {
      const hidden = s.server.open(other);
      s.server.begin(hidden.id, "a title please");
      s.server.end(hidden.id);
      // The real one tells about an agent's turns too, whoever follows its parent.
      s.server.say("turn/completed", { threadId: hidden.id, turn: { id: "x", status: "completed" } });
    }
    await Bun.sleep(TIMES.check + 50);
    expect(s.statuses).toEqual(["working"]);
    expect(s.now().activeSessionId).toBe(id);
    expect(await s.file()).toEqual(["user: slow work"]);
  });

  test("bugs 3 and 4: trying again is no failure; a failed turn is, once, with its text", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    s.server.begin(id, "limit");
    await waitUntil(() => s.now().status === "working");
    const error = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" };
    s.server.say("error", { threadId: id, error, willRetry: true }, id);
    await waitUntil(() => s.activity.at(-1)?.verb === "Reconnecting");
    expect([s.now().status, s.failures]).toEqual(["working", []]);
    s.server.say("error", { threadId: id, error, willRetry: false }, id);
    s.server.end(id, "failed", error);
    await idle(s);
    expect(s.failures).toEqual(["You've hit your usage limit."]);
    expect(await s.file()).toEqual(["user: limit", "system: You've hit your usage limit."]);
  });

  test("the end of a turn that got lost is found, also when nothing more comes", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    const turn = s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    Object.assign(turn, { status: "completed", completedAt: Date.now() / 1000 });
    (s.server.threads.get(id) as { status: object }).status = { type: "idle" };
    await idle(s);
    expect(s.statuses).toEqual(["working", "idle"]);
  });

  test("bug 13: the connection breaks in a turn: nothing twice, nothing lost, and no reply with a hole", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    const partial: string[] = [];
    s.bus.on("transcript.partial", (e) => void partial.push(e.payload.text));
    s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    s.server.item(id, { type: "commandExecution", command: "/bin/zsh -lc ls", status: "completed" });
    const reply = s.server.item(id, { type: "agentMessage", text: "" }, false);
    const word = (delta: string) =>
      s.server.say("item/agentMessage/delta", { threadId: id, itemId: reply.id, delta }, id);
    word("one ");
    await waitUntil(() => partial.join("") === "one ");
    const joined = () => s.server.calls.filter((c) => c.method === "thread/turns/list").length;
    const before = joined();
    s.server.hangUp();
    s.server.item(id, { type: "commandExecution", command: "/bin/zsh -lc pwd", status: "completed" });
    await waitUntil(() => joined() > before);
    await Bun.sleep(50);
    word("three ");
    s.server.finishItem(id, { ...reply, text: "one two three " });
    s.server.end(id);
    await idle(s);
    expect(partial.join("")).toBe("one ");
    expect((await s.file()).filter((l) => l.startsWith("user:") || l.startsWith("assistant: one"))).toEqual([
      "user: work",
      "user: ",
      "user: ",
      "assistant: one two three ",
    ]);
    expect(s.statuses).toEqual(["working", "idle"]);
    expect(s.replies).toEqual(["one two three "]);
  });

  test("a long conversation opened again: read back to what is there, in its order", async () => {
    const s = setup();
    const { id } = s.server.open({ createdAt: 1 });
    for (let i = 0; i < 25; i++) {
      s.server.begin(id, `prompt ${i}`);
      s.server.end(id);
    }
    const link = s.make(Date.now() + 60_000);
    const all = Array.from({ length: 25 }, (_, i) => `user: prompt ${i}`);
    await waitUntil(async () => s.now().activeSessionId === id && (await s.file()).length === 25);
    expect(await s.file()).toEqual(all);
    link.close();
    const before = s.server.calls.filter((c) => c.method === "thread/turns/list").length;
    s.server.begin(id, "prompt 25");
    s.server.end(id);
    s.make(Date.now() + 60_000);
    await waitUntil(async () => (await s.file()).length === 26);
    expect(await s.file()).toEqual([...all, "user: prompt 25"]);
    expect(s.server.calls.filter((c) => c.method === "thread/turns/list").length).toBe(before + 1);
  });

  test("the window is gone while Codex finishes its turn: history, but no status", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    s.window.open = false;
    s.store.updateThread(ID, { status: "exited" });
    s.server.item(id, { type: "agentMessage", text: "Finished alone." });
    s.server.end(id);
    await waitUntil(async () => (await s.file()).length === 2);
    await Bun.sleep(30);
    expect(s.now().status).toBe("exited");
  });
});

describe("waiting for the user", () => {
  test("bug 26: nothing is open after a while: what the terminal asks, or that it wants an account", async () => {
    for (const [account, text] of [
      [{ account: { type: "chatgpt" }, requiresOpenaiAuth: true }, "Codex is asking something in its terminal"],
      [{ account: null, requiresOpenaiAuth: true }, "Sign in to Codex in its terminal"],
    ] as const) {
      const s = setup();
      s.server.answers.set("account/read", () => account);
      const link = s.make();
      await waitUntil(() => s.now().pendingInput !== undefined);
      expect(s.now()).toMatchObject({ status: "needs_input", pendingInput: { kind: "terminal", text } });
      await expect(link.prompt("hello")).rejects.toThrow("answer it there first");
      const { id } = s.server.open();
      await waitUntil(() => s.now().activeSessionId === id && s.now().status === "idle");
      expect(s.now().pendingInput).toBeUndefined();
      expect(await link.prompt("hello")).toBe("submitted");
    }
  });

  test("an approval nobody has a card for, also of an agent; one that is answered at once is no news", async () => {
    const s = setup();
    const { id } = s.server.open();
    const child = s.server.open({ parentThreadId: id });
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    s.server.status(id, "active", ["waitingOnApproval"]);
    s.server.status(id, "active");
    await Bun.sleep(TIMES.waiting * 2);
    expect(s.statuses).toEqual(["working"]);
    const command = "/bin/zsh -lc 'rm -rf build'";
    s.server.status(child.id, "active", ["waitingOnApproval"]);
    s.server.say("item/commandExecution/requestApproval", { threadId: child.id, command }, undefined, 7);
    await waitUntil(() => s.now().status === "needs_input");
    expect(s.now().pendingInput).toMatchObject({ text: "Bash: rm -rf build", toolName: "Bash" });
    // Not a word from here: an answer, even an error, would be the answer.
    expect(s.server.calls.every((c) => c.method !== undefined)).toBe(true);
    s.server.status(child.id, "active");
    await waitUntil(() => s.now().status === "working" && s.now().pendingInput === undefined);
  });

  test("an agent still waits when the main turn is over, and after the connection broke", async () => {
    const s = setup();
    const { id } = s.server.open();
    const child = s.server.open({ parentThreadId: id });
    s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    s.server.status(child.id, "active", ["waitingOnUserInput"]);
    await waitUntil(() => s.now().status === "needs_input");
    s.server.end(id);
    await waitUntil(() => s.statuses.at(-2) === "idle" && s.now().status === "needs_input");
    const seen = s.statuses.length;
    const joined = () => s.server.calls.filter((c) => c.method === "thread/resume").length;
    const before = joined();
    s.server.hangUp();
    await waitUntil(() => joined() > before);
    await Bun.sleep(TIMES.waiting * 2);
    expect(s.statuses.length).toBe(seen);
    s.server.status(child.id, "idle");
    await waitUntil(() => s.now().status === "idle" && !s.now().pendingInput);
  });

  test("a Codex that cannot be followed: the user is told, once it goes on nothing is left of that", async () => {
    const s = setup();
    const { id } = s.server.open();
    s.server.begin(id, "work");
    s.server.answers.set("thread/loaded/list", () => {
      throw new Error("unknown method");
    });
    s.make();
    await waitUntil(() => s.now().status === "needs_input");
    expect(s.now().pendingInput?.text).toContain("cannot follow this Codex");
    s.server.answers.clear();
    await waitUntil(() => s.now().status === "working" && s.now().pendingInput === undefined);
  });
});

describe("prompts and Stop", () => {
  async function ready(text?: string) {
    const s = setup();
    const { id } = s.server.open();
    const link = s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    if (text) {
      s.server.begin(id, text);
      await waitUntil(() => s.now().status === "working");
    }
    const sent = () => s.server.calls.filter((c) => /^turn\/(start|steer)$/.test(c.method)).map((c) => c.method);
    return { ...s, id, link, sent };
  }

  test("idle, working, instead: a turn, into the turn, a turn after the end of this one", async () => {
    const s = await ready();
    expect(await s.link.prompt("slow one")).toBe("submitted");
    await waitUntil(() => s.now().status === "working");
    await expect(s.link.prompt("two")).rejects.toThrow("accepted when idle");
    expect(await s.link.prompt("two", "queue")).toBe("queued");
    expect(await s.link.prompt("three", "interrupt")).toBe("submitted");
    await waitUntil(async () => (await s.file()).at(-1) === "assistant: Echo: three");
    expect(s.sent()).toEqual(["turn/start", "turn/steer", "turn/start"]);
    expect(await s.file()).toEqual([
      "user: slow one",
      "user: two",
      "user: [Request interrupted by user]",
      "user: three",
      "assistant: Echo: three",
    ]);
  });

  test("bug 16: the turn ended a moment ago: the prompt begins the next one, once", async () => {
    const s = await ready("work");
    s.server.answers.set("turn/steer", () => {
      s.server.end(s.id);
      throw new Error("no active turn to steer");
    });
    expect(await s.link.prompt("and this", "queue")).toBe("submitted");
    expect(s.sent()).toEqual(["turn/steer", "turn/start"]);
    await waitUntil(async () => (await s.file()).at(-1) === "assistant: Echo: and this");
  });

  test("bug 17: the answer to a prompt gets lost: it is looked for, and sent again only when it is not there", async () => {
    const s = await ready();
    for (const arrives of [true, false]) {
      let first = true;
      s.server.answers.set("turn/start", (p) => {
        if (!first) return s.server.own["turn/start"]?.(p);
        first = false;
        if (arrives) s.server.own["turn/start"]?.(p);
        s.server.hangUp();
        return undefined;
      });
      const text = arrives ? "came through" : "got lost";
      expect(await s.link.prompt(text)).toBe("submitted");
      await waitUntil(async () => (await s.file()).at(-1) === `assistant: Echo: ${text}`);
      expect((await s.file()).filter((l) => l === `user: ${text}`)).toHaveLength(1);
    }
    expect(s.sent()).toHaveLength(3);
  });

  test("bug 17, into a turn: without a sign of it nothing is sent again, and the user is told", async () => {
    const s = await ready("work");
    s.server.answers.set("turn/steer", () => void s.server.hangUp());
    await expect(s.link.prompt("maybe", "queue")).rejects.toThrow("look in its terminal");
    expect(s.sent()).toEqual(["turn/steer"]);
  });

  test("Stop: idle when Codex says so; what was written so far is kept, though Codex forgets it", async () => {
    const s = await ready("work");
    const reply = s.server.item(s.id, { type: "agentMessage", text: "" }, false);
    s.server.say("item/agentMessage/delta", { threadId: s.id, itemId: reply.id, delta: "half a" }, s.id);
    expect(await s.link.interrupt()).toBe(true);
    await idle(s);
    expect(await s.file()).toEqual(["user: work", "assistant: half a", "user: [Request interrupted by user]"]);
    expect(s.replies).toEqual([]);
    expect(await s.link.interrupt()).toBe(true); // nothing to stop
    expect(s.server.calls.filter((c) => c.method === "turn/interrupt")).toHaveLength(1);
  });

  test("control characters and an empty prompt do not reach Codex", async () => {
    const s = await ready();
    await expect(s.link.prompt(" \u0007 ")).rejects.toThrow("empty");
    await s.link.prompt("a\u001b[31mb");
    await waitUntil(async () => (await s.file())[0] === "user: a[31mb");
  });
});
