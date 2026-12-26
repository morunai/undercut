/** What a handoff does to the row when things go well and when they do not: a real store and git, a stand-in window. */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentInfo, Thread, TranscriptMessage } from "@ccx/protocol";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import type { ThreadPatch } from "../interfaces";
import { MemoryAuditLog } from "../permissions/audit";
import { createStore } from "../store";
import { makeProject, makeSession, makeThread } from "../store/fixtures";
import { tempDir } from "../testing";
import type { ThreadHands } from "../threads/service";
import { recoverHandoff } from "./recover";
import { Handoffs, handoffArrived } from "./service";

const ID = "thr_a";

function setup() {
  const folder = tempDir("handoff-");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  let time = 1_800_000_000_000;
  const clock = { now: () => (time += 1000) };
  const store = createStore({ path: ":memory:", clock });
  const bus = new InMemoryEventBus({ clock });
  store.insertProject(makeProject({ repoPath: folder }));
  store.insertThread(makeThread({ id: ID, cwd: folder, worktreePath: folder, title: "The shop", pinned: true }));
  store.upsertSession(makeSession({ id: "s1", threadId: ID, startedAt: time }));
  store.updateThread(ID, { activeSessionId: "s1", unread: { at: 5, text: "Done?" } });

  const chats = new Map<string, TranscriptMessage[]>();
  const say = (session: string, kind: "user" | "assistant_text", text: string, uuid = `u${clock.now()}`) => {
    const list = chats.get(session) ?? [];
    list.push({ kind, text, uuid, sessionId: session, ts: clock.now() } as TranscriptMessage);
    chats.set(session, list);
    return uuid;
  };
  say("s1", "user", "Build the shop");
  say("s1", "assistant_text", "Built. Anything else?");

  /** What was done to the window, in order; and what goes wrong there. */
  const did: string[] = [];
  const wrong: { clear?: boolean; start?: string; read?: string; check?: string; elsewhere?: string } = {};
  let prompt: string | undefined;
  const hands: ThreadHands = {
    check: async () => {
      if (wrong.check) throw new CcxError("conflict", wrong.check);
    },
    clear: async () => {
      did.push("clear");
      return wrong.clear !== false;
    },
    start: async (text, newSessionId) => {
      const t = store.getThread(ID) as Thread;
      const mode = newSessionId ? "with an id" : t.activeSessionId ? `resumes ${t.activeSessionId}` : "new";
      did.push(`${t.agent ?? "claude"} ${mode}`);
      if (text === undefined) return;
      if (wrong.start) throw new Error(wrong.start);
      prompt = text;
    },
  };
  const agents: AgentInfo[] = [
    { id: "claude", name: "Claude", ready: true, features: [] },
    { id: "codex", name: "Codex", ready: true, features: [] },
  ];
  let queue: Promise<unknown> = Promise.resolve();
  const audit = new MemoryAuditLog();
  const transcripts = {
    page: async ({ threadId, sessionId = "" }: { threadId: string; sessionId?: string }) => {
      if (wrong.read && did.includes("clear")) throw new Error(wrong.read);
      return { threadId, sessionId, messages: [...(chats.get(sessionId) ?? [])] };
    },
  };
  const setStatus = (id: string, status: Thread["status"]) => {
    const previousStatus = store.getThread(id)?.status ?? "idle";
    const thread = store.updateThread(id, { status });
    if (previousStatus !== status) bus.publish("thread.status", { threadId: id, status, previousStatus }, id);
    return thread;
  };
  const handoffs = new Handoffs({
    store,
    bus,
    clock,
    threads: {
      setStatus,
      sessionStarted: (s) => store.activateSession(s),
      withHands: (_id, work) => {
        const mine = queue.then(() => work(hands));
        queue = mine.catch(() => {});
        return mine;
      },
    },
    transcripts,
    agents: { current: () => agents, refresh: async () => agents },
    runsElsewhere: (id) => id === wrong.elsewhere,
    audit,
    lookMs: 0,
  });
  const now = () => store.getThread(ID) as Thread;
  /** What the agent that starts does when all is well: its session, with the text in it. */
  const arrive = (session: string) => {
    if (!store.getSession(session)) {
      store.activateSession(makeSession({ id: session, threadId: ID, ...(now().agent ? { agent: "codex" } : {}) }));
    }
    say(session, "user", prompt as string);
    handoffs.prompted(ID, prompt as string);
    say(session, "assistant_text", "I go on.");
  };
  const go = async (to = "codex", more: object = {}) =>
    handoffs.start(ID, { to, digest: (await handoffs.preview(ID, to)).digest, ...more });
  const set = (patch: ThreadPatch) => store.updateThread(ID, patch);
  return {
    ...{ folder, git, store, bus, chats, say, did, wrong, agents, audit, transcripts, handoffs, now, arrive, go, set },
    setStatus,
    prompt: () => prompt as string,
  };
}
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "none",
    (err: Error) => err.message,
  );

describe("over to the other agent", () => {
  test("the row changes its agent and nothing else; the old session ends and stays", async () => {
    const s = setup();
    const before = s.now();
    const { text } = await s.handoffs.preview(ID, "codex");
    const given = await s.go("codex", { note: "Quickly" });
    expect(s.did).toEqual(["clear", "codex new"]);
    expect(given).toMatchObject({ agent: "codex", status: "idle", handoff: { state: "starting", sessionId: "s1" } });
    expect(given.activeSessionId).toBeUndefined();
    const other = ({ agent, handoff, activeSessionId, updatedAt, canFork, resumable, ...rest }: Thread) => rest;
    expect(other(given)).toEqual(other(before));
    expect(s.store.getSession("s1")).toMatchObject({ endReason: "handoff" });
    expect(s.prompt()).toContain("> Quickly");
    for (const line of text.split("\n")) expect(s.prompt()).toContain(line);

    s.arrive("x1");
    expect(s.now()).toMatchObject({ handoff: { state: "done" }, activeSessionId: "x1", title: "The shop" });
    const head = s.git("rev-parse", "HEAD");
    expect(s.store.getSessionHandoff("x1")).toMatchObject({ fromSessionId: "s1", head });
    // Never the text.
    const [entry] = s.audit.entries;
    expect(entry).toMatchObject({ kind: "thread.handoff", from: "claude", to: "codex", threadId: ID });
    expect(entry?.bytes).toBe(Buffer.byteLength(s.prompt()));
    expect(JSON.stringify(entry)).not.toContain("Quickly");
  });

  test("two at once are one, also when the first is still under way", async () => {
    const s = setup();
    const { digest } = await s.handoffs.preview(ID, "codex");
    const both = await Promise.all([1, 2].map(() => s.handoffs.start(ID, { to: "codex", digest })));
    expect(both[1]).toEqual(both[0] as Thread);
    expect(s.did).toEqual(["clear", "codex new"]);
  });

  test("back to an agent that was here: its session, and only what it does not know", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    s.say("x1", "user", "Now the cart");
    writeFileSync(join(s.folder, "cart.ts"), "1\n");
    s.git("add", ".");
    s.git("commit", "-q", "-m", "The cart");
    const p = await s.handoffs.preview(ID, "claude");
    expect(p).toMatchObject({ resumes: true, recipient: "Anthropic", from: "codex" });
    expect(p.text).toContain("Now the cart");
    expect(p.text).toContain("The cart");
    expect(p.text).toContain("cart.ts");
    expect(p.text).not.toContain("Built. Anything else?");
    await s.go("claude");
    expect(s.did.at(-1)).toBe("claude resumes s1");
    s.arrive("s1");
    expect(s.now()).toMatchObject({ activeSessionId: "s1", handoff: { from: "codex", state: "done" } });
    await s.go("codex");
    expect(s.did.at(-1)).toBe("codex resumes x1");
    expect(s.prompt().match(/\[Undercut handoff/g)).toHaveLength(1);

    // Its old conversation is gone from the disk: a new one, with everything.
    const t = setup();
    await t.go();
    t.arrive("x1");
    t.chats.delete("s1");
    expect((await t.handoffs.preview(ID, "claude")).resumes).toBeUndefined();
    const over = await t.go("claude");
    expect(t.did.at(-1)).toBe("claude with an id");
    expect(over.activeSessionId).toBeUndefined();
  });

  test("back after more than one conversation with the other agent: what was said in all of them", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    s.say("x1", "user", "All prices in cents");
    s.say("x1", "assistant_text", "They are.");
    s.store.updateSession("x1", { endedAt: 1_900_000_000_000, endReason: "clear" });
    s.store.activateSession(makeSession({ id: "x2", threadId: ID, agent: "codex", startedAt: 1_900_000_000_000 }));
    s.say("x2", "user", "Rename the button");
    const { text } = await s.handoffs.preview(ID, "claude");
    expect(text).not.toContain("Built. Anything else?");
    expect(text.indexOf("> All prices in cents")).toBeGreaterThan(0);
    expect(text.indexOf("> Rename the button")).toBeGreaterThan(text.indexOf("> All prices in cents"));
    await s.go("claude");
    expect(s.prompt()).toContain("> All prices in cents");
  });

  test("Claude's word that it began got lost: its conversation says it", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    s.chats.delete("s1");
    await s.go("claude");
    const mine = s.store.listSessions({ threadId: ID }).find((x) => !["s1", "x1"].includes(x.id))?.id as string;
    expect(await handoffArrived(s, s.now())).toBe(false);
    s.say(mine, "user", s.prompt());
    s.setStatus(ID, "exited");
    await Bun.sleep(20);
    expect(s.now()).toMatchObject({ activeSessionId: mine, handoff: { state: "done" } });
  });
});

describe("refused, and nothing was touched", () => {
  const untouched = (s: ReturnType<typeof setup>) => {
    expect(s.did).toEqual([]);
    expect(s.now().agent).toBeUndefined();
    expect(s.now().handoff).toBeUndefined();
  };
  test.each<[string, (s: ReturnType<typeof setup>) => void, RegExp]>([
    [
      "not ready",
      (s) => Object.assign(s.agents[1] as object, { ready: false, reason: "Update Codex." }),
      /Update Codex/,
    ],
    ["no conversation", (s) => void s.set({ activeSessionId: null }), /Nothing to hand over yet/],
    ["not a word in it", (s) => void s.chats.clear(), /Nothing to hand over yet/],
    ["outside", (s) => void s.set({ unmanaged: true }), /outside Undercut/],
    [
      "open elsewhere",
      (s) => void s.set({ openElsewhere: { pid: 2, pids: [2], sessionId: "s1", duplicate: false, since: 1 } }),
      /another terminal/,
    ],
    [
      "the folder is gone",
      (s) => void Object.assign(s.wrong, { check: "The folder /x no longer exists." }),
      /no longer exists/,
    ],
  ])("%s", async (_name, prepare, says) => {
    const s = setup();
    const { digest } = await s.handoffs.preview(ID, "codex");
    prepare(s);
    expect(await refusal(s.handoffs.start(ID, { to: "codex", digest }))).toMatch(says);
    untouched(s);
  });

  test("a first turn that is written down a moment after it was told is waited for", async () => {
    const s = setup();
    const written = s.chats.get("s1") ?? [];
    s.chats.clear();
    setTimeout(() => s.chats.set("s1", written), 150);
    expect((await s.handoffs.preview(ID, "codex")).text).toContain("Build the shop");
    untouched(s);
  });

  test("an unknown agent, and a note that is too long in bytes", async () => {
    const s = setup();
    expect(await refusal(s.handoffs.preview(ID, "gemini"))).toMatch(/unknown agent/);
    expect(await refusal(s.go("codex", { note: "ệ".repeat(1400) }))).toMatch(/too long/);
    untouched(s);
  });

  test("the conversation went on, unless its turn is to be stopped", async () => {
    const s = setup();
    const { digest } = await s.handoffs.preview(ID, "codex");
    s.say("s1", "user", "Wait, one more");
    expect(await refusal(s.handoffs.start(ID, { to: "codex", digest }))).toMatch(/has gone on/);
    untouched(s);

    s.setStatus(ID, "working");
    const seen = await s.handoffs.preview(ID, "codex");
    expect(seen.warnings).toMatchObject([{ kind: "working" }]);
    expect(await refusal(s.handoffs.start(ID, { to: "codex", digest: seen.digest }))).toMatch(/Claude is working/);
    // However much it writes meanwhile, one confirmation is enough; also when it is done by then.
    for (let i = 0; i < 5; i++) s.say("s1", "assistant_text", `Step ${i}`);
    s.setStatus(ID, "idle");
    await s.handoffs.start(ID, { to: "codex", digest: seen.digest, stopWork: true });
    expect(s.prompt()).toContain("Step 4");
  });

  test("not even then, when what the user read was taken back", async () => {
    const s = setup();
    s.say("s1", "user", "Delete the tests");
    s.setStatus(ID, "working");
    const { digest } = await s.handoffs.preview(ID, "codex");
    s.chats.get("s1")?.pop();
    s.say("s1", "user", "Keep the tests");
    expect(await refusal(s.go("codex", { digest, stopWork: true }))).toMatch(/has gone on/);
    s.set({ activeSessionId: null });
    untouched(s);
  });
});

describe("it goes wrong on the way", () => {
  const isBack = (s: ReturnType<typeof setup>) => {
    expect(s.now().agent).toBeUndefined();
    expect(s.now()).toMatchObject({ activeSessionId: "s1", title: "The shop" });
    expect(s.now().handoff).toBeUndefined();
  };

  test("bug 21: the first agent does not end: the second one never starts", async () => {
    const s = setup();
    s.wrong.clear = false;
    expect(await refusal(s.go())).toBe("Claude did not stop, so Codex was not started.");
    expect(s.did).toEqual(["clear"]);
    isBack(s);
  });

  test("its last words cannot be read, or the other one cannot start: the first is resumed", async () => {
    for (const [what, why] of [
      ["read", "disk full"],
      ["start", "no more terminals"],
    ] as const) {
      const s = setup();
      s.wrong[what] = why;
      const said = await refusal(s.go());
      expect(said).toContain(why);
      expect(said).toContain("Claude has the thread again.");
      expect(s.did.at(-1)).toBe("claude resumes s1");
      expect(s.store.getSession("s1")?.endedAt).toBeUndefined();
      isBack(s);
      // And the next try is like the first.
      s.wrong[what] = undefined;
      s.did.length = 0;
      expect((await s.go()).agent).toBe("codex");
    }
  });

  test("the row cannot be written: nothing of it is", async () => {
    const s = setup();
    const { updateSession } = s.store;
    s.store.updateSession = () => {
      s.store.updateSession = updateSession;
      throw new Error("database is locked");
    };
    expect(await refusal(s.go())).toContain("database is locked");
    expect(s.did).toEqual(["clear", "claude resumes s1"]);
    isBack(s);
  });

  test("the other one ends before it has the text: failed, and back is one call", async () => {
    const s = setup();
    await s.go();
    s.setStatus(ID, "needs_input"); // it asks whether to trust the folder
    expect(s.now().handoff?.state).toBe("starting");
    expect(await refusal(s.handoffs.preview(ID, "claude"))).toMatch(/still taking over/);
    s.setStatus(ID, "exited");
    await Bun.sleep(20);
    expect(s.now()).toMatchObject({
      agent: "codex",
      handoff: { state: "failed", error: expect.stringContaining("Codex") },
    });
    const [a, b] = await Promise.all([s.handoffs.undo(ID), s.handoffs.undo(ID)]);
    expect(a).toEqual(b);
    isBack(s);
    expect(s.did.at(-1)).toBe("claude resumes s1");
    expect(await refusal(s.handoffs.undo(ID))).toMatch(/was not handed over/);
  });

  test("the other one never had the text, and the user works on with it: Claude hears of that, whoever goes back", async () => {
    const s = setup();
    await s.go();
    s.setStatus(ID, "exited");
    await Bun.sleep(20);
    expect(s.now().handoff?.state).toBe("failed");
    s.store.activateSession(makeSession({ id: "x1", threadId: ID, agent: "codex" }));
    s.say("x1", "user", "Then do the cart");
    s.handoffs.prompted(ID, "Then do the cart");
    expect(s.now()).toMatchObject({ agent: "codex", handoff: { state: "done" } });
    expect(s.store.getSessionHandoff("x1")).toMatchObject({ fromSessionId: "s1" });
    const p = await s.handoffs.preview(ID, "claude");
    expect(p.resumes).toBe(true);
    expect(p.text).toContain("Then do the cart");
    await s.handoffs.undo(ID);
    expect((await s.handoffs.preview(ID, "codex")).resumes).toBe(true);
  });

  test("an earlier session that does not come up again is not asked for a second time", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    await s.go("claude");
    s.arrive("s1");
    await s.go("codex");
    expect(s.did.at(-1)).toBe("codex resumes x1");
    s.setStatus(ID, "exited");
    await Bun.sleep(20);
    expect(s.now().handoff?.state).toBe("failed");
    await s.handoffs.undo(ID);
    await s.go("codex");
    expect(s.did.at(-1)).toBe("codex new");
  });

  test("the conversation to go on with is open in another terminal", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    s.did.length = 0;
    s.wrong.elsewhere = "s1";
    expect(await refusal(s.go("claude"))).toMatch(/with Claude is open in another terminal/);
    expect(await refusal(s.handoffs.undo(ID))).toMatch(/with Claude is open in another terminal/);
    expect(s.did).toEqual([]);
  });

  test("back after the other one had it: it remembers, for the next time", async () => {
    const s = setup();
    await s.go();
    s.arrive("x1");
    const back = await s.handoffs.undo(ID);
    expect(back.handoff).toBeUndefined();
    expect(s.did.at(-1)).toBe("claude resumes s1");
    s.say("s1", "user", "Said after that");
    const p = await s.handoffs.preview(ID, "codex");
    expect(p.resumes).toBe(true);
    expect(p.text).toContain("Said after that");
    expect(p.text).not.toContain("Build the shop");
  });
});

describe("what is queued for an agent that works", () => {
  const PATH = "/Users/me/shop/cart.ts is broken, do not touch the payment code";
  const queue = (s: ReturnType<typeof setup>, ...texts: string[]) => {
    s.setStatus(ID, "working");
    for (const text of texts) s.handoffs.prompted(ID, text);
  };

  test("goes along, all of it: also what looks like a command, and what was said before in other words", async () => {
    const s = setup();
    s.say("s1", "user", "commit and push the fix");
    queue(s, "Go on");
    s.say("s1", "user", "Go on");
    queue(s, PATH, "/review-api the new route", "commit", "/compact");
    const p = await s.handoffs.preview(ID, "codex");
    for (const line of [`> ${PATH}`, "> /review-api the new route", "> commit"]) {
      expect(p.text.split("\n")).toContain(line);
    }
    expect(p.text).not.toContain("/compact");
    expect(p.text.match(/> Go on/g)).toHaveLength(1);
    expect(p.warnings[0]?.text).toContain("and 3 messages of yours that Claude has not read yet");
    await s.handoffs.start(ID, { to: "codex", digest: p.digest, stopWork: true });
    for (const line of p.text.split("\n")) expect(s.prompt()).toContain(line);
  });

  test("the other agent cannot start: they are not forgotten, and it is said", async () => {
    const s = setup();
    queue(s, PATH);
    s.wrong.start = "no more terminals";
    expect(await refusal(s.go("codex", { stopWork: true }))).toMatch(/Claude has the thread again.*queued/);
    s.wrong.start = undefined;
    s.setStatus(ID, "idle");
    await s.go();
    expect(s.prompt()).toContain(`> ${PATH}`);
    // It ended before it had them: the same.
    s.setStatus(ID, "exited");
    await Bun.sleep(20);
    await s.handoffs.undo(ID);
    expect((await s.handoffs.preview(ID, "codex")).text).toContain(PATH);
    s.handoffs.prompted(ID, "Something else");
    expect((await s.handoffs.preview(ID, "codex")).text).not.toContain(PATH);
  });
});

test("warnings: background jobs, somebody else in the folder, and a limit with its end", async () => {
  const s = setup();
  s.chats.get("s1")?.push(
    ...([
      { kind: "tool_use", toolUseId: "t", name: "Bash", input: { command: "npm run dev", run_in_background: true } },
      { kind: "tool_result", toolUseId: "t", content: "Running", backgroundTaskId: "b1" },
    ].map((m, i) => ({
      ...m,
      uuid: `b${i}`,
      sessionId: "s1",
      ts: 1_800_000_000_500,
    })) as unknown as TranscriptMessage[]),
  );
  s.store.insertThread(makeThread({ id: "thr_b", cwd: s.folder, title: "The bill", status: "working" }));
  s.store.upsertStatusline({
    threadId: "thr_b",
    updatedAt: 1,
    raw: { agentLimits: [{ usedPct: 100, windowMin: 300, resetsAt: 1_800_003_600_000 }] },
  });
  const { warnings } = await s.handoffs.preview(ID, "codex");
  expect(warnings.map((w) => w.kind)).toEqual(["background", "sameFolder", "limit"]);
  expect(warnings[1]?.text).toContain('"The bill"');
  expect(warnings[2]?.text).toMatch(/Codex has reached its usage limit. It can go on .*at \d\d:\d\d\.$/);
});

describe("after a restart", () => {
  const starting = (agent: "claude" | "codex") => {
    const s = setup();
    s.set({
      agent,
      activeSessionId: agent === "codex" ? null : "s1",
      handoff: { from: "claude", to: "codex", at: 1_800_000_000_000, state: "starting", sessionId: "s1" },
    });
    return s;
  };
  test.each([
    ["nothing was stopped yet", "claude", true, false],
    ["between the two", "claude", false, false],
    ["the row was the other one's, its window not", "codex", false, false],
  ] as const)("%s: back with the first, and said", async (_name, agent, runs, arrived) => {
    const s = starting(agent);
    const t = await recoverHandoff({ store: s.store, ccxHome: s.folder }, s.now(), runs, async () => arrived);
    expect(t?.agent).toBeUndefined();
    expect(t).toMatchObject({ activeSessionId: "s1", handoff: { state: "failed" } });
    expect(t?.handoff?.error).toContain("Claude still has the thread");
  });
  test.each([
    ["the other one runs", true, false],
    ["it had the text and ended", false, true],
  ] as const)("%s: it stays", async (_name, runs, arrived) => {
    const s = starting("codex");
    expect(
      await recoverHandoff({ store: s.store, ccxHome: s.folder }, s.now(), runs, async () => arrived),
    ).toBeUndefined();
    expect(s.now()).toMatchObject({ agent: "codex", handoff: { state: "starting" } });
  });
});
