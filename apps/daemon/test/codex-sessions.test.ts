/**
 * Opened again, lost with tmux, forked, and its model chosen: Codex threads with the real Codex against the local model
 * (opt-in, see codex-contract.test.ts):
 *
 *   bun run check:codex
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { ClaudeModel, Thread } from "@ccx/protocol";
import { outline, type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(90_000);
const codex = process.env.CCX_TEST_CODEX ?? "";
type RealThread = Awaited<ReturnType<RealCodex["open"]>>;
const said = async (t: RealThread) => outline(await t.chat()).filter((l) => l.startsWith("> "));

describe.skipIf(!codex)("a Codex thread over time", () => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, "codex-sessions");
  });
  afterAll(async () => {
    await on?.close();
    expect(on?.left() ?? []).toEqual([]);
  });

  const quit = async (t: RealThread) => {
    t.type("/quit");
    await Bun.sleep(400);
    t.key("Enter");
    await t.is("exited");
  };
  const fork = async (t: RealThread, body: object = {}) => {
    const made = await on.api<{ thread: Thread }>("POST", `/v1/threads/${t.id}/fork`, body);
    if (made.httpStatus !== 201) throw new Error(JSON.stringify(made));
    return on.follow(made.thread);
  };
  const lastAsked = (text: string) => on.model.asked.filter((a) => a.user === text).at(-1);

  test.concurrent("bug 1: opened again it is the same conversation, and the model gets all of it", async () => {
    const t = await on.open();
    await t.turn("remember the word pelican");
    const { activeSessionId } = await t.now();
    await quit(t);
    await on.api("POST", `/v1/threads/${t.id}/open`);
    await t.turn("which word?");
    expect((await t.now()).activeSessionId).toBe(activeSessionId as string);
    expect(lastAsked("which word?")?.body).toContain("remember the word pelican");
    expect(await said(t)).toEqual(["> remember the word pelican", "> which word?"]);
    // Nothing was said yet: Codex has nothing to go on with, and begins anew without an error.
    const empty = await on.open();
    await empty.shows("Ask Codex");
    await until(async () => (await empty.now()).activeSessionId, "its conversation");
    await quit(empty);
    await on.api("POST", `/v1/threads/${empty.id}/open`);
    await empty.turn("first words");
  });

  test.concurrent("bug 15: forked from an app: the chat begins with the parent's, and each goes its own way", async () => {
    const t = await on.open();
    await t.turn("in the parent");
    const parent = (await t.now()).activeSessionId as string;
    const f = await fork(t);
    expect(await f.now()).toMatchObject({ agent: "codex", kind: "fork", forkedFromSessionId: parent });
    await until(async () => (await said(f)).length === 1, "the parent's messages");
    expect(outline(await f.chat())).toEqual(["> in the parent", expect.stringContaining("Echo")]);
    // The parent's turn is no news of the fork's.
    expect(f.statuses()).toEqual([]);
    expect((await f.now()).unread).toBeUndefined();
    expect((await f.now()).activeSessionId).not.toBe(parent);
    await f.turn("only in the fork");
    await t.turn("only in the parent");
    expect(await said(f)).toEqual(["> in the parent", "> only in the fork"]);
    expect(await said(t)).toEqual(["> in the parent", "> only in the parent"]);
    expect(lastAsked("only in the fork")?.body).toContain("in the parent");
    // Closed before a word of its own, it is still that fork.
    const g = await fork(t, { title: "second" });
    await until(async () => (await g.now()).activeSessionId, "its conversation");
    const own = (await g.now()).activeSessionId as string;
    await quit(g);
    await on.api("POST", `/v1/threads/${g.id}/open`);
    await g.turn("still the fork");
    expect((await g.now()).activeSessionId).toBe(own);
  });

  test.concurrent("[fork] in the middle of a turn, with a prompt of its own", async () => {
    const t = await on.open();
    await t.turn("one");
    await t.send("slow 6 two");
    await t.shows("word2");
    const f = await fork(t, { prompt: "three" });
    await on.read("three");
    await f.is("idle");
    await until(async () => (await said(f)).at(-1) === "> three", "its prompt in the chat");
    expect((await said(f))[0]).toBe("> one");
    expect((await f.now()).unread?.text).toContain("three");
    await t.is("idle", 10_000);
    expect(outline(await t.chat()).at(-1)).toContain("word23");
  });

  test.concurrent("[start] a prompt right after the thread is made goes behind the one it starts with", async () => {
    const t = await on.open({ prompt: "slow 1 first" });
    expect(await t.send("second", { whileWorking: "queue" })).toMatchObject({ httpStatus: 200 });
    await on.read("second");
    await t.is("idle");
    expect(await said(t)).toEqual(["> slow 1 first", "> second"]);
    // A command starts a Codex that is not running, and is typed there: on its command line it would be said.
    await quit(t);
    expect(await t.send("/compact", { asCommand: true })).toMatchObject({ delivery: "submitted" });
    await until(async () => (await t.chat()).at(-1)?.kind === "compact_boundary", "compacted");
    expect(on.model.asked.some((a) => a.user === "/compact")).toBe(false);
  });

  test.concurrent("[model] the thread's own list; what is chosen is used next, and shown with the usage", async () => {
    const t = await on.open();
    const models = async () => (await on.api<{ models: ClaudeModel[] }>("GET", `/v1/models?threadId=${t.id}`)).models;
    await t.shows("Ask Codex");
    const list = await models();
    expect(list.find((m) => m.id === "gpt-5.5")).toMatchObject({ name: "GPT-5.5", modelId: "gpt-5.5" });
    const efforts = (id: string) => list.find((m) => m.id === id)?.efforts;
    expect(efforts("gpt-6-sol")).not.toEqual(efforts("gpt-5.5"));
    const line = () => on.mac.statusline(t.id);
    await until(() => line()?.model === "GPT-5.5", "the model in the statusline");
    const choose = (body: object) =>
      on.api<{ applied?: boolean; error?: { message: string } }>("POST", `/v1/threads/${t.id}/model`, body);
    expect(await choose({ model: "gpt-5.5", effort: "low" })).toMatchObject({ applied: true });
    await t.turn("with little effort");
    expect(lastAsked("with little effort")).toMatchObject({ model: "gpt-5.5" });
    expect(lastAsked("with little effort")?.body).toContain('"effort":"low"');
    await until(() => line()?.contextTokens, "the usage");
    expect(line()).toMatchObject({ modelId: "gpt-5.5", effort: "low" });
    expect(line()?.limit5hPct).toBeUndefined();
    expect(line()?.agentLimits).toEqual([
      { usedPct: 43, windowMin: 300, resetsAt: expect.any(Number) },
      { usedPct: 12, windowMin: 10080, resetsAt: expect.any(Number) },
    ]);
    // Its faster tier is the model's own setting.
    expect((await choose({ model: "gpt-6-sol", effort: "max" })).httpStatus).toBe(200);
    await until(() => line()?.model === "GPT-6-Sol · Fast" && line()?.effort === "max", "the other model");
    // A level the next model does not have is not kept.
    await choose({ model: "gpt-5.5" });
    await until(() => line()?.modelId === "gpt-5.5" && line()?.effort === "medium", "a level it has");
    await t.turn("back again");
    expect(lastAsked("back again")).toMatchObject({ model: "gpt-5.5" });
    // An app that knows only Claude's models.
    const refused = await choose({ model: "opus" });
    expect(refused.httpStatus).toBe(409);
    expect(refused.error?.message).toStartWith("This is a Codex thread");
    expect((await choose({ effort: "none at all" })).httpStatus).toBe(400);
    await quit(t);
    expect((await on.api("GET", `/v1/models?threadId=${t.id}`)).httpStatus).toBe(409);
    expect((await choose({ effort: "high" })).httpStatus).toBe(409);
  });
});

describe.skipIf(!codex)("an earlier conversation shown again", () => {
  test("[session] /resume to one that is still open: prompts go into what the terminal shows, also after a restart", async () => {
    const on = await startRealCodex(codex, "codex-resume");
    try {
      const t = await on.open();
      await t.turn("in the first");
      const first = (await t.now()).activeSessionId as string;
      await t.send("/new", { asCommand: true });
      await Bun.sleep(1200);
      await t.turn("in the second");
      const second = (await t.now()).activeSessionId as string;
      expect(second).not.toBe(first);
      const shows = (id: string) =>
        until(async () => (await t.now()).activeSessionId === id, `conversation ${id}`, 5000);

      await t.send(`/resume ${first}`, { asCommand: true });
      await shows(first);
      await t.turn("back in the first");
      expect(await said(t)).toEqual(["> in the first", "> back in the first"]);
      expect(t.screen()).toContain("back in the first");

      await t.send(`/resume ${second}`, { asCommand: true });
      await shows(second);
      // Nothing was said in it since, and the other one is newer.
      await on.stopDaemon();
      await on.start();
      await Bun.sleep(1500);
      expect((await t.now()).activeSessionId).toBe(second);
      await t.turn("after the restart");
      expect(await said(t)).toEqual(["> in the second", "> after the restart"]);
      expect(t.screen()).toContain("after the restart");
    } finally {
      await on.close();
    }
  });
});

describe.skipIf(!codex)("tmux is lost", () => {
  test("bug 1: the thread waits, and opens with the same conversation; one that worked goes on by itself", async () => {
    const on = await startRealCodex(codex, "codex-recovery");
    try {
      const t = await on.open();
      await t.turn("before the loss");
      const { activeSessionId } = await t.now();
      const busy = await on.open({ prompt: "slow 9 busy" });
      await busy.is("working");
      await busy.shows("word7"); // the daemon looks once a second who works
      spawnSync("tmux", ["-L", on.env.CCX_TMUX_SOCKET, "kill-server"]);
      await t.is("dormant", 20_000);
      await until(
        async () => (await said(busy)).length > 0 && (await busy.now()).status === "idle",
        "the busy one",
        20_000,
      );
      const recovery = () => on.mac.events.flatMap((e) => (e.type === "recovery" ? [e.payload.recovery] : [])).at(-1);
      await until(() => recovery()?.resumable.some((r) => r.threadId === busy.id && r.resumed), "it is said", 20_000);
      await on.api("POST", `/v1/threads/${t.id}/open`);
      const opened = await on.follow(await t.now());
      await opened.turn("after it");
      expect((await opened.now()).activeSessionId).toBe(activeSessionId as string);
      expect(await said(opened)).toEqual(["> before the loss", "> after it"]);
    } finally {
      await on.close();
    }
  });
});
