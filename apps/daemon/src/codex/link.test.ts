/** What a link makes of what Codex says, and what it sends: the real ingest and store, a stand-in for the server. */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { PermissionDecisionRequest, PermissionRequest, ThreadStatus } from "@ccx/protocol";
import { type FakeCodexServer, fakeCodexServer } from "../../test/fixtures/fake-codex-server";
import { systemClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { DaemonHookIngest } from "../hooks/ingest";
import { createIdProvider } from "../ids";
import { createPermissionBroker } from "../permissions";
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
  echo: 40,
  over: 60,
  check: 150,
  retry: 20,
  retryMax: 60,
  lost: 300,
  ready: 400,
  answer: 200,
  stop: 400,
  arrival: 400,
  listed: 200,
  planBox: 300,
  planLook: 30,
};

const running: (() => void)[] = [];
afterEach(() => {
  for (const stop of running.splice(0)) stop();
});

function setup(opts: { status?: ThreadStatus; server?: FakeCodexServer; prompted?: boolean; cards?: boolean } = {}) {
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
  const broker = opts.cards ? createPermissionBroker({ store, bus, clock: systemClock, threads }) : undefined;
  /** The terminal's question under a plan, and every Esc with what the thread did then. */
  const box = { up: false, stuck: false, escapes: [] as (ThreadStatus | undefined)[] };
  const replies: string[] = [];
  const failures: string[] = [];
  const hooks = new DaemonHookIngest({
    store,
    bus,
    threads,
    clock: systemClock,
    ids,
    exportsDir: home,
    ...(broker ? { permissions: broker } : {}),
    onTurnFailed: (_id, text) => void failures.push(text),
    exporter: { export: async (_thread, message) => void replies.push(message) },
  });
  // In the daemon it looks after `pendingInput` too, and must leave Codex's screen alone.
  const watcher = new NeedsInputWatcher({
    store,
    bus,
    threads,
    clock: systemClock,
    ...(broker ? { permissions: broker } : {}),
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
      ...(broker ? { pendingPermissions: (id) => broker.pendingCount(id) } : {}),
      planBox: {
        shown: async () => box.up,
        dismiss: async () => {
          box.escapes.push(store.getThread(ID)?.status);
          box.up = box.stuck;
        },
      },
      ...(opts.prompted ? { prompted: true } : {}),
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
  const cards = () => store.listPermissions({ threadId: ID, status: ["pending"] });
  const decide = (card: PermissionRequest, req: Partial<PermissionDecisionRequest>) =>
    broker?.decide(card.id, { decision: "allow", threadId: ID, inputDigest: card.inputDigest, ...req });
  const state = { home, socket, server, store, bus, statuses, replies, failures, activity, window };
  return { ...state, make, now, file, box, cards, decide };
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

  test("back to a conversation that is still open: the terminal shows it, prompts go there, also after a restart", async () => {
    const s = setup();
    const first = s.server.open().id;
    const link = s.make();
    await waitUntil(() => s.now().activeSessionId === first);
    await link.prompt("one");
    const second = s.server.open().id;
    await waitUntil(() => s.now().activeSessionId === second);
    await link.prompt("two");
    // A goal that is worked on in the background is none of the terminal's.
    s.server.say("thread/goal/updated", { threadId: first, turnId: "t", goal: {} });
    await Bun.sleep(TIMES.echo * 2);
    expect(s.now().activeSessionId).toBe(second);

    s.server.say("thread/goal/cleared", { threadId: first });
    await waitUntil(() => s.now().activeSessionId === first);
    await link.prompt("three");
    await waitUntil(async () => (await s.file(first)).at(-1) === "assistant: Echo: three");
    await Bun.sleep(TIMES.echo);
    s.server.say("thread/goal/updated", { threadId: second, turnId: null, goal: {} });
    await waitUntil(() => s.now().activeSessionId === second);
    await Bun.sleep(TIMES.echo);
    s.server.say("thread/goal/cleared", { threadId: first });
    await waitUntil(() => s.now().activeSessionId === first);
    link.close();
    (s.server.threads.get(first) as { updatedAt: number }).updatedAt = 1;
    s.make();
    const joined = s.server.calls.length;
    await waitUntil(() => s.server.calls.slice(joined).some((c) => c.method === "thread/resume"));
    await Bun.sleep(TIMES.echo * 2);
    expect(s.now().activeSessionId).toBe(first);
    // One that began while nobody looked is what the terminal shows.
    s.server.hangUp();
    const third = s.server.open({ createdAt: Math.floor(Date.now() / 1000) + 1 }).id;
    await waitUntil(() => s.now().activeSessionId === third);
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
      [
        { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
        "A question before it starts, usually whether you trust this folder",
      ],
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

  test("Codex answers late: the prompt is waited for, never sent twice; without a sign of it the user is told", async () => {
    const s = await ready();
    s.server.answers.set("turn/start", (p) => {
      setTimeout(() => s.server.own["turn/start"]?.(p), TIMES.answer + 150);
      return undefined;
    });
    expect(await s.link.prompt("take your time")).toBe("submitted");
    await waitUntil(async () => (await s.file()).at(-1) === "assistant: Echo: take your time");
    s.server.answers.set("turn/start", () => undefined);
    await expect(s.link.prompt("into the void")).rejects.toThrow("look in its terminal");
    expect(s.sent()).toEqual(["turn/start", "turn/start"]);
  });

  test("bug 17, into a turn: without a sign of it nothing is sent again, and the user is told", async () => {
    const s = await ready("work");
    s.server.answers.set("turn/steer", () => void s.server.hangUp());
    await expect(s.link.prompt("maybe", "queue")).rejects.toThrow("look in its terminal");
    expect(s.sent()).toEqual(["turn/steer"]);
  });

  test("while a reply is written, what is queued waits for its end, in its order; Stop and send now do not", async () => {
    const s = await ready("work");
    const reply = () => {
      const item = s.server.item(s.id, { type: "agentMessage", text: "" }, false);
      s.server.say("item/agentMessage/delta", { threadId: s.id, itemId: item.id, delta: "half a" }, s.id);
      return item;
    };
    const first = reply();
    await waitUntil(() => s.activity.length > 1);
    await Bun.sleep(20);
    expect(await s.link.prompt("slow one", "queue")).toBe("queued");
    expect(await s.link.prompt("slow two", "queue")).toBe("queued");
    await Bun.sleep(50);
    expect(s.sent()).toEqual([]);
    s.server.finishItem(s.id, { ...first, text: "half a reply" });
    await waitUntil(() => s.sent().length === 2);
    await waitUntil(async () => (await s.file()).length === 4);
    expect(await s.file()).toEqual(["user: work", "assistant: half a reply", "user: slow one", "user: slow two"]);

    // The turn ends with the reply: they begin the next one.
    const last = reply();
    await Bun.sleep(20);
    await s.link.prompt("slow three", "queue");
    s.server.finishItem(s.id, { ...last, text: "Done." });
    s.server.end(s.id);
    await waitUntil(async () => (await s.file()).at(-1) === "user: slow three");
    expect(s.now().status).toBe("working");

    reply();
    await Bun.sleep(20);
    await s.link.prompt("four", "queue");
    expect(await s.link.prompt("five", "interrupt")).toBe("submitted");
    await waitUntil(async () => (await s.file()).at(-1) === "assistant: Echo: four\n\nfive");

    // Typed in the terminal it cuts the reply off: what was on the screen stays.
    s.server.begin(s.id, "again");
    reply();
    s.server.user(s.id, "stop that");
    await waitUntil(async () => (await s.file()).at(-1) === "user: stop that");
    expect((await s.file()).at(-2)).toBe("assistant: half a");
    // The window closes, or its thread is handed over: nothing more is said to it.
    const sent = s.sent().length;
    reply();
    await Bun.sleep(20);
    await s.link.prompt("six", "queue");
    await s.link.halt(TIMES.stop);
    await Bun.sleep(100);
    expect(s.sent()).toHaveLength(sent);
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

describe("cards", () => {
  const COMMAND = "item/commandExecution/requestApproval";
  async function working() {
    const s = setup({ cards: true });
    const { id } = s.server.open({ cwd: s.home });
    const link = s.make();
    await waitUntil(() => s.now().activeSessionId === id);
    const turn = s.server.begin(id, "work");
    await waitUntil(() => s.now().status === "working");
    const request = (n: number, method: string, params: object) => {
      s.server.status(id, "active", ["waitingOnApproval"]);
      s.server.say(method, { threadId: id, turnId: turn.id, ...params }, undefined, n);
    };
    return { ...s, id, link, turn, request };
  }

  test("several at once: each has its own, whatever begins or ends meanwhile", async () => {
    const s = await working();
    s.request(1, COMMAND, { itemId: "a", command: "make a" });
    s.request(2, COMMAND, { itemId: "b", command: "make b" });
    await waitUntil(() => s.cards().length === 2);
    s.server.item(s.id, { type: "commandExecution", command: "ls" });
    await waitUntil(async () => (await s.file()).length > 2);
    expect(s.cards().map((c) => c.toolInput)).toEqual([{ command: "make a" }, { command: "make b" }]);
    const [a, b] = s.cards() as [PermissionRequest, PermissionRequest];
    s.decide(b, { decision: "deny", message: "not b" });
    await waitUntil(() => s.server.replies.length === 1);
    expect(s.server.replies).toEqual([{ id: 2, result: { decision: "decline" } }]);
    expect(s.now().status).toBe("needs_input");
    // The words go into the same turn.
    await waitUntil(() => s.server.calls.some((c) => c.method === "turn/steer"));
    expect(s.server.calls.at(-1)?.params).toMatchObject({ expectedTurnId: s.turn.id, input: [{ text: "not b" }] });
    s.decide(a, {});
    await waitUntil(() => s.server.replies.length === 2);
    s.server.status(s.id, "active");
    await waitUntil(() => s.now().status === "working");
  });

  test("bug 14: answered in the terminal: the card goes and nothing is said from here", async () => {
    const s = await working();
    s.request(1, COMMAND, { itemId: "a", command: "make a" });
    await waitUntil(() => s.cards().length === 1);
    s.server.say("serverRequest/resolved", { threadId: s.id, requestId: 1 });
    s.server.status(s.id, "active");
    await waitUntil(() => s.cards().length === 0 && s.now().status === "working");
    expect(s.server.replies).toEqual([]);
  });

  test("the connection breaks: a new card when Codex asks again; one nobody can show is left to the terminal", async () => {
    const s = await working();
    s.request(1, COMMAND, { itemId: "a", command: "make a" });
    await waitUntil(() => s.cards().length === 1);
    const [old] = s.cards();
    const joined = () => s.server.calls.filter((c) => c.method === "thread/resume").length;
    const before = joined();
    s.server.hangUp();
    await waitUntil(() => joined() > before);
    s.request(1, COMMAND, { itemId: "a", command: "make a" });
    await waitUntil(() => s.cards().length === 1 && s.cards()[0]?.id !== old?.id);
    s.server.say("serverRequest/resolved", { threadId: s.id, requestId: 1 });
    // Its change was never seen here.
    s.request(2, "item/fileChange/requestApproval", { itemId: "unseen" });
    await waitUntil(() => s.now().pendingInput?.text === "Codex asks to change files");
    expect(s.cards()).toEqual([]);
    expect(s.server.replies).toEqual([]);
  });

  test("a patch that waits when the daemon starts has its card, and is in the chat", async () => {
    const s = setup({ cards: true });
    const { id } = s.server.open({ cwd: s.home });
    s.server.begin(id, "work");
    const changes = [{ path: "/w/a.ts", kind: { type: "add" }, diff: "hi\n" }];
    s.server.item(id, { type: "fileChange", id: "p", changes }, false);
    s.server.status(id, "active", ["waitingOnApproval"]);
    const resume = s.server.own["thread/resume"];
    s.server.answers.set("thread/resume", (p) => {
      setTimeout(() => s.server.say("item/fileChange/requestApproval", { threadId: id, itemId: "p" }, undefined, 1), 1);
      return resume?.(p);
    });
    s.make();
    await waitUntil(() => s.cards().length === 1);
    expect(s.cards()[0]?.toolInput).toEqual({ file_path: "/w/a.ts", content: "hi\n" });
    expect(await s.file()).toEqual(["user: work", "assistant: Write"]);
  });

  test("a patch shows what it changes, and a question and its answer are in the chat", async () => {
    const s = await working();
    const changes = [{ path: "/w/a.ts", kind: { type: "add" }, diff: "hi\n" }];
    s.server.item(s.id, { type: "fileChange", id: "p", changes }, false);
    s.request(1, "item/fileChange/requestApproval", { itemId: "p" });
    await waitUntil(() => s.cards().length === 1);
    expect(s.cards()[0]).toMatchObject({ toolName: "Write", toolInput: { file_path: "/w/a.ts", content: "hi\n" } });
    s.decide(s.cards()[0] as PermissionRequest, {});
    await waitUntil(() => s.server.replies.length === 1);
    s.request(2, "item/tool/requestUserInput", {
      itemId: "q",
      questions: [{ id: "c", question: "Which?", options: [] }],
    });
    await waitUntil(() => s.cards().length === 1);
    s.decide(s.cards()[0] as PermissionRequest, { answers: { "Which?": "đỏ" } });
    await waitUntil(() => s.server.replies.length === 2);
    expect(s.server.replies[1]?.result).toEqual({ answers: { c: { answers: ["đỏ"] } } });
    await waitUntil(async () => (await s.file()).at(-1) === 'user: "Which?"="đỏ"');
  });
});

describe("a finished plan", () => {
  const PLAN = { mode: "plan", settings: { model: "m", reasoning_effort: "medium" } };
  async function planned(up = true) {
    const s = setup({ cards: true });
    const { id } = s.server.open({ preview: "before" });
    s.server.answers.set("thread/resume", (p) => {
      const usual = { mode: "default", settings: { model: "m", reasoning_effort: "high" } };
      return { thread: s.server.threads.get(p.threadId), collaborationMode: usual, serviceTier: null };
    });
    const link = s.make();
    await waitUntil(() => link.following);
    s.server.say("thread/settings/updated", { threadId: id, threadSettings: { collaborationMode: PLAN } }, id);
    s.server.begin(id, "plan it");
    s.server.item(id, { type: "plan", text: "# Plan" });
    s.server.item(id, { type: "agentMessage", text: "Here it is." });
    s.box.up = up;
    s.server.end(id);
    if (up) await waitUntil(() => s.cards().length === 1 && s.now().status === "needs_input");
    const begun = () => s.server.calls.filter((c) => c.method === "turn/start").map((c) => c.params);
    return { ...s, id, link, begun };
  }

  test("bug 6: yes: the terminal's question goes first, then one turn, in the mode and with the effort of before", async () => {
    const s = await planned();
    expect(s.cards()[0]).toMatchObject({ toolName: "ExitPlanMode", toolInput: { plan: "# Plan" } });
    expect(s.replies).toEqual([]); // the card is the news
    expect(s.now().permissionMode).toBe("plan");
    s.decide(s.cards()[0] as PermissionRequest, {});
    await waitUntil(() => s.begun().length === 1);
    expect(s.box).toMatchObject({ up: false, escapes: ["working"] });
    expect(s.begun()[0]).toMatchObject({
      input: [{ text: "Implement the plan." }],
      collaborationMode: { mode: "default", settings: { model: "m", reasoning_effort: "high" } },
    });
    await waitUntil(() => s.now().status === "idle");
    expect(s.begun()).toHaveLength(1);
  });

  test("bug 7: Esc only to the question: never in a turn, nor when it is gone", async () => {
    // Answered in the terminal: a turn runs when the app's prompt comes.
    const s = await planned();
    s.server.begin(s.id, "slow Implement the plan.");
    await waitUntil(() => s.cards().length === 0 && s.now().status === "working");
    expect(await s.link.prompt("and this", "queue")).toBe("queued");
    s.server.end(s.id);
    await waitUntil(() => s.now().status === "idle");
    expect(s.box.escapes).toEqual([]);
    // Taken away there: the card goes too.
    const t = await planned();
    t.box.up = false;
    await waitUntil(() => t.cards().length === 0 && t.now().status === "idle");
    await t.link.prompt("something else");
    expect(t.box.escapes).toEqual([]);
    expect(t.begun().map((b) => b.collaborationMode)).toEqual([undefined]);
  });

  test("the question does not go away: nothing is sent, and the user is told", async () => {
    const s = await planned();
    s.box.stuck = true;
    await expect(s.link.prompt("something else")).rejects.toThrow("answer it in its terminal first");
    expect(s.begun()).toEqual([]);
    expect(s.now().pendingInput?.text).toContain("carry out its plan");
  });

  test("the terminal does not ask: an end like any other", async () => {
    const s = await planned(false);
    await waitUntil(() => s.now().status === "idle" && s.replies.length === 1);
    expect(s.replies).toEqual(["Here it is."]);
    expect(s.cards()).toEqual([]);
  });
});

test("started with a prompt: one from an app goes behind it, and there is no idle in between", async () => {
  const s = setup({ prompted: true });
  s.server.answers.set("account/read", () => ({ account: {}, requiresOpenaiAuth: true }));
  const link = s.make();
  await waitUntil(() => s.now().status === "needs_input");
  const { id } = s.server.open();
  await waitUntil(() => s.now().activeSessionId === id && s.now().status === "working");
  const mine = link.prompt("second", "queue");
  await Bun.sleep(50);
  expect(s.server.calls.some((c) => c.method.startsWith("turn/"))).toBe(false);
  s.server.begin(id, "slow first");
  expect(await mine).toBe("queued");
});

test("what is chosen for the next turn, and the account's limits by the length of their window", async () => {
  const s = setup();
  const efforts = (...all: string[]) => all.map((reasoningEffort) => ({ reasoningEffort }));
  const models = [
    { model: "a", displayName: "A", supportedReasoningEfforts: efforts("low", "max"), defaultReasoningEffort: "low" },
    { model: "b", displayName: "B", supportedReasoningEfforts: efforts("low"), defaultReasoningEffort: "low" },
  ];
  s.server.answers.set("model/list", (p) =>
    p.cursor ? { data: [models[1]] } : { data: [models[0]], nextCursor: "2" },
  );
  s.server.answers.set("thread/settings/update", () => ({}));
  const { id } = s.server.open({ model: "a", reasoningEffort: "max" } as object);
  const link = s.make();
  expect((await link.models()).map((m) => [m.id, m.efforts])).toEqual([
    ["a", ["low", "max"]],
    ["b", ["low"]],
  ]);
  await link.choose("b", undefined);
  // Not a level that model has not.
  expect(s.server.calls.at(-1)?.params).toEqual({ threadId: id, model: "b", effort: "low" });
  await expect(link.choose("opus", undefined)).rejects.toThrow("This is a Codex thread");
  await expect(link.choose(undefined, "ultra")).rejects.toThrow('no effort level "ultra" for "A"');
  const window = (usedPercent: number, windowDurationMins: number) => ({
    usedPercent,
    windowDurationMins,
    resetsAt: 9,
  });
  // A plan with only a week: it comes first, and is still a week.
  s.server.say("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: window(7, 10080) } });
  s.server.say("account/rateLimits/updated", { rateLimits: { limitId: "one-model", primary: window(99, 300) } });
  await waitUntil(() => s.store.getStatusline(ID)?.agentLimits?.length === 1);
  expect(s.store.getStatusline(ID)).toMatchObject({ modelId: "a", effort: "max" });
  expect(s.store.getStatusline(ID)?.agentLimits).toEqual([{ usedPct: 7, windowMin: 10080, resetsAt: 9000 }]);
  expect(s.store.getStatusline(ID)?.limit7dPct).toBeUndefined();
});
