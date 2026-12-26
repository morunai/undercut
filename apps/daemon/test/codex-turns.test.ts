/**
 * Status, chat, prompts and Stop of a Codex thread, with the real Codex against the local model (opt-in, see
 * codex-contract.test.ts):
 *
 *   bun run check:codex
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Thread } from "@ccx/protocol";
import { outline, type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(90_000);
const codex = process.env.CCX_TEST_CODEX ?? "";

describe.skipIf(!codex)("a Codex thread as the apps see it", () => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, "codex-turns");
  });
  afterAll(async () => {
    await on?.close();
    expect(on?.left() ?? []).toEqual([]);
  });

  test("[status] a turn: working, then idle and unread with its reply; the chat has it", async () => {
    const t = await on.open({ prompt: "slow 2 first" });
    await t.is("working", 8000);
    await t.is("idle", 8000);
    const now = await t.now();
    expect(now).toMatchObject({ agent: "codex", title: "slow 2 first", resumable: true });
    expect(now.unread?.text).toContain("word7");
    expect(outline(await t.chat())).toEqual(["> slow 2 first", expect.stringContaining("word0 word1")]);
    await t.turn("hello again");
    expect(outline(await t.chat()).slice(2)).toEqual(["> hello again", expect.stringContaining("Echo")]);
    expect(t.statuses().filter((s) => s === "working")).toHaveLength(2);
    expect(t.line().at(-1)).toMatchObject({ state: "done", verb: "Worked" });
  });

  test.concurrent("[status] sent into a turn: read at its next step, one turn, and nothing twice in the chat", async () => {
    const t = await on.open();
    await t.send("run sleep 2");
    await until(async () => (await t.chat()).at(-1)?.kind === "tool_use", "the command in the chat");
    expect((await t.send("too early")).httpStatus).toBe(409);
    expect(await t.send("more", { whileWorking: "queue" })).toMatchObject({ delivery: "queued" });
    await on.read("more");
    await t.is("idle");
    await Bun.sleep(500);
    expect(t.statuses()).toEqual(["working", "idle"]);
    const chat = outline(await t.chat());
    expect(chat).toEqual([
      "> run sleep 2",
      'Bash {"command":"sleep 2"}',
      "= ",
      "> more",
      expect.stringContaining("Echo"),
    ]);
    expect(outline(t.heard())).toEqual(chat);
  });

  test.concurrent("[prompt] queued while a reply is written: the reply is finished first; typed there, it is cut off", async () => {
    const t = await on.open();
    await t.turn("hello");
    await t.send("slow 3 whole");
    await t.shows("word3");
    expect(await t.send("queued words", { whileWorking: "queue" })).toMatchObject({ delivery: "queued" });
    expect(await t.send("and more", { whileWorking: "queue" })).toMatchObject({ delivery: "queued" });
    await on.read("and more");
    await t.is("idle");
    const chat = outline(await t.chat()).slice(2);
    expect(chat.filter((l) => l.startsWith(">"))).toEqual(["> slow 3 whole", "> queued words", "> and more"]);
    expect(chat[1]).toMatch(/^word0 .*word11 $/);

    await t.send("slow 9 cut");
    await t.shows("word7");
    t.type("typed there");
    await Bun.sleep(400);
    t.key("Enter");
    await on.read("typed there");
    await t.is("idle");
    const cut = outline(await t.chat()).slice(-4);
    expect(cut[0]).toBe("> slow 9 cut");
    expect(cut[1]).toStartWith("word0 word1 ");
    expect(cut[2]).toBe("> typed there");
    expect(cut[3]).toContain("Echo");
  });

  test.concurrent("[stop] from an app and with Esc: idle at once, no news, and what was written stays", async () => {
    const t = await on.open();
    // The words of a very first reply may begin before the conversation can be followed.
    await t.turn("hello");
    await on.api("PATCH", `/v1/threads/${t.id}`, { read: true });
    for (const stop of [t.stop, () => t.key("Escape")]) {
      await t.send("slow 9 words");
      await t.is("working");
      await Bun.sleep(1000);
      await stop();
      await t.is("idle", 1500);
      await until(async () => (await t.chat()).at(-1)?.kind === "user", "the end in the chat", 2000);
      expect(outline(await t.chat()).slice(-3)).toEqual([
        "> slow 9 words",
        expect.stringContaining("word0 word1 "),
        "> [Request interrupted by user]",
      ]);
      expect((await t.now()).unread).toBeUndefined();
    }
    expect((await t.stop()).httpStatus).toBe(200); // nothing to stop
    await t.turn("still there");
  });

  test.concurrent("[stop] a command in the background goes on, as with Esc in the terminal; `/stop` ends it", async () => {
    const t = await on.open();
    await t.turn('tool exec_command {"cmd":"sleep 71","yield_time_ms":1000}');
    const runs = (cmd: string) => spawnSync("pgrep", ["-f", `^${cmd}$`]).status === 0;
    for (const stop of [t.stop, () => t.key("Escape")]) {
      await t.send('tool exec_command {"cmd":"sleep 72","yield_time_ms":30000}');
      await until(() => runs("sleep 72"), "it runs");
      await Bun.sleep(700); // one that has only just begun is ended with the turn
      await stop();
      await t.is("idle", 2000);
      expect([runs("sleep 71"), runs("sleep 72")]).toEqual([true, true]);
    }
    expect(await t.send("/stop", { asCommand: true })).toMatchObject({ delivery: "submitted" });
    await until(() => !runs("sleep 71") && !runs("sleep 72"), "all of them ended", 5000);
  });

  test.concurrent("[prompt] send now: the turn is stopped and the prompt read", async () => {
    const t = await on.open();
    await t.send("slow 9");
    await t.is("working");
    await t.shows("word2");
    expect(await t.send("instead", { whileWorking: "interrupt" })).toMatchObject({ delivery: "submitted" });
    await on.read("instead");
    await t.is("idle");
    expect(outline(await t.chat()).slice(-2)).toEqual(["> instead", expect.stringContaining("Echo")]);
  });

  test.concurrent("[prompt] a Codex that hangs for a while gets it once", async () => {
    const t = await on.open();
    await t.turn("before");
    const server = on.serverPid(t.id) as number;
    process.kill(server, "SIGSTOP");
    const sent = t.send("only once");
    await Bun.sleep(12_000);
    process.kill(server, "SIGCONT");
    expect(await sent).toMatchObject({ delivery: "submitted" });
    await on.read("only once");
    await t.is("idle");
    await Bun.sleep(1000);
    expect(on.model.asked.filter((a) => a.user === "only once")).toHaveLength(1);
    expect(outline(await t.chat()).filter((l) => l === "> only once")).toHaveLength(1);
  });

  test.concurrent("[prompt] a draft in the terminal stays; text with a slash is said, not run", async () => {
    const t = await on.open();
    await t.shows("Ask Codex");
    t.type("my draft");
    await t.shows("my draft");
    await t.turn("/status is what I said");
    await on.read("/status is what I said");
    expect(t.screen()).toContain("› my draft");
    // A command would go to the model behind the draft.
    expect(await t.send("/compact", { asCommand: true })).toMatchObject({ httpStatus: 409 });
    t.key("C-c");
    await until(() => !t.screen().includes("my draft"), "an empty box");
    expect(await t.send("/compact", { asCommand: true })).toMatchObject({ delivery: "submitted" });
    await until(async () => (await t.chat()).at(-1)?.kind === "compact_boundary", "compacted");
    await t.is("idle");
    expect(await t.send("!echo from the shell", { asCommand: true })).toMatchObject({ delivery: "submitted" });
    await until(async () => outline(await t.chat()).at(-1) === "= from the shell", "the command in the chat");
    await t.is("idle");
    expect(await t.send("not sent", { submit: false })).toMatchObject({ delivery: "pending" });
    await t.shows("› not sent");
    expect(on.model.asked.some((a) => a.user.includes("not sent"))).toBe(false);
  });

  test.concurrent("[status] an approval: the thread waits with what is asked; answered there, it goes on", async () => {
    const t = await on.open();
    await t.send("esc echo outside");
    await t.is("needs_input");
    expect((await t.card()).summary).toBe("Bash: echo outside");
    expect((await t.send("now?", { whileWorking: "queue" })).httpStatus).toBe(409);
    await t.asks();
    t.type("y");
    await t.is("idle");
    expect((await t.now()).pendingInput).toBeUndefined();
    expect(t.statuses().slice(0, 3)).toEqual(["working", "needs_input", "working"]);
    // Stop ends the question too.
    await t.send("esc echo never");
    await t.is("needs_input");
    await t.stop();
    await t.is("idle", 1500);
    expect(outline(await t.chat()).slice(-3)).toEqual([
      'Bash {"command":"echo never"}',
      "= error Declined.",
      "> [Request interrupted by user]",
    ]);
  });

  test.concurrent("bug 3: a usage limit: idle and failed within 2 s, with Codex's words", async () => {
    const t = await on.open();
    await t.turn("before");
    const from = Date.now();
    await t.send("limit");
    await until(async () => (await t.now()).unread?.failed === true, "failed", 2000);
    await t.is("idle", 2000 - (Date.now() - from));
    expect((await t.now()).unread?.text).toContain("hit your usage limit");
    await until(async () => (await t.chat()).at(-1)?.kind === "system", "the error in the chat", 1000);
    expect(outline(await t.chat()).at(-1)).toStartWith("api_error: You");
    await t.turn("after");
    expect((await t.now()).unread?.failed).toBeUndefined();
  });

  test.concurrent("bugs 3 and 4: a server error: working while Codex tries again, then failed", async () => {
    const t = await on.open();
    await t.send("http500");
    await until(() => t.line().some((a) => a.verb === "Reconnecting"), "it says that it tries again", 10_000);
    expect((await t.now()).unread).toBeUndefined();
    expect((await t.now()).status).toBe("working");
    await t.is("idle", 60_000);
    expect((await t.now()).unread).toMatchObject({ failed: true });
    expect(t.statuses()).toEqual(["working", "idle"]);
    expect(outline(await t.chat()).filter((l) => l.startsWith("api_error"))).toHaveLength(1);
  });

  test.concurrent("[chat] commands, a failed one, a patch, a tool of ccx, a plan", async () => {
    const t = await on.open();
    await t.turn('run echo it\\\'s "fine"; exit 3');
    expect((await t.now()).title).toStartWith("run echo");
    await t.turn("patch");
    await t.turn('tool mcp__ccx/set_status_note {"note":"halfway"}');
    await t.turn("pp");
    const chat = outline(await t.chat());
    const at = (start: string) => chat.findIndex((l) => l.startsWith(start));
    expect(chat[1]).toBe(`Bash ${JSON.stringify({ command: 'echo it\\\'s "fine"; exit 3' })}`);
    expect(chat[2]).toBe("= error Exit code 3\nit's fine");
    expect(chat[at("Write")]).toBe(`Write ${JSON.stringify({ file_path: `${on.repo}/hello.txt`, content: "hi\n" })}`);
    expect(chat[at("mcp__ccx__set_status_note")]).toBe('mcp__ccx__set_status_note {"note":"halfway"}');
    expect(chat.at(-1)).toContain("plan");
    await until(() => t.heard().length === chat.length, "all of it heard");
    expect(outline(t.heard())).toEqual(chat);
    // Another agent reads it as any other thread.
    const reader = await on.open();
    await reader.turn(`tool mcp__ccx/read_threads {"threads":["${t.id}"]}`);
    expect(outline(await reader.chat())[2]).toContain("# Test plan");
  });

  test.concurrent("[chat] a reply shows while it is written, and is the same message when it is done", async () => {
    const t = await on.open();
    await t.turn("hello"); // as above
    const before = t.live().length;
    await t.turn("slow 3 live");
    await until(() => t.heard().at(-1)?.kind === "assistant_text", "the reply");
    const done = t.heard().at(-1);
    if (done?.kind !== "assistant_text") throw new Error("no reply");
    const parts = t.live().slice(before);
    expect(parts.length).toBeGreaterThan(5);
    expect(new Set(parts.map((p) => p.messageId))).toEqual(new Set([done.messageId as string]));
    expect(parts.map((p) => p.text).join("")).toBe(done.text);
    expect(parts.at(-1)?.final).toBe(true);
  });

  test.concurrent("[session] /new, /fork and back: the thread follows its terminal, nothing said is lost", async () => {
    const t = await on.open();
    const command = async (text: string) => {
      await t.send(text, { asCommand: true });
      await Bun.sleep(1200);
    };
    await t.turn("in the first");
    const first = (await t.now()).activeSessionId as string;
    await command("/new");
    await t.turn("in the second");
    const second = (await t.now()).activeSessionId as string;
    expect(second).not.toBe(first);
    expect(outline(await t.chat())).toEqual(["> in the second", expect.stringContaining("Echo")]);
    expect(outline(await t.chat(`?sessionId=${first}`))[0]).toBe("> in the first");

    await command("/fork");
    await t.turn("in the fork");
    const fork = (await t.now()).activeSessionId as string;
    expect([first, second]).not.toContain(fork);
    const said = outline(await t.chat()).filter((l) => l.startsWith(">"));
    expect(said).toEqual(["> in the second", "> in the fork"]);
    // As with Claude Code: what was forked stays beside it.
    const { threads } = await on.api<{ threads: { agent?: string; activeSessionId?: string }[] }>("GET", "/v1/state");
    const before = threads.find((x) => x.activeSessionId === second) as { id: string };
    expect(before).toMatchObject({ agent: "codex", status: "exited" });
    // This Codex still has it open, and only one may write it.
    const opened = await on.api<{ error?: { message: string } }>("POST", `/v1/threads/${before.id}/open`);
    expect(opened.httpStatus).toBe(409);
    expect(opened.error?.message).toContain('is still open in "in the first"');
    const forked = await on.api<{ thread: Thread }>("POST", `/v1/threads/${before.id}/fork`, {});
    await on.follow(forked.thread).turn("from before the fork");
    expect(t.statuses().at(-1)).toBe("idle");
  });

  test.concurrent("[session] rewound in the terminal: the chat has only what is left, then what follows", async () => {
    const t = await on.open();
    await t.turn("keep this");
    await t.turn("say this better");
    await t.turn("the last");
    const { activeSessionId } = await t.now();
    const said = async () => outline(await t.chat()).filter((l) => l.startsWith(">"));
    /** To the prompt before the last one, and everything from it on is gone. */
    const rewind = async (left: string[]) => {
      for (const key of ["Escape", "Escape", "Left"]) {
        t.key(key);
        await Bun.sleep(500);
      }
      t.key("Enter");
      await until(async () => (await said()).join() === left.join(), `only ${left}`, 5000).catch(async (err) => {
        throw new Error(`${err.message}: ${await said()}\n${t.screen()}`);
      });
    };
    await rewind(["> keep this"]);
    // Codex put the text back into its box; a prompt from an app is another one.
    await t.turn("said better");
    expect(await said()).toEqual(["> keep this", "> said better"]);
    expect((await t.now()).activeSessionId).toBe(activeSessionId as string);
    // Nothing is left of it.
    t.key("C-c");
    await rewind([]);
    await t.turn("from the beginning");
    expect(await said()).toEqual(["> from the beginning"]);
  });

  test.concurrent("bug 2: an agent of its own ends nothing; when that one asks, the thread waits", async () => {
    const t = await on.open();
    const spawn = (message: string) =>
      t.send(`tool multi_agent_v1/spawn_agent ${JSON.stringify({ message, agent_type: "default" })}`);
    await spawn("slow 2 child");
    await on.read("slow 2 child");
    await t.is("idle");
    await t.send("slow 4 main");
    await Bun.sleep(3000); // the child has ended meanwhile
    expect((await t.now()).status).toBe("working");
    await t.is("idle");
    expect(t.statuses()).toEqual(["working", "idle", "working", "idle"]);
    const chat = outline(await t.chat());
    expect(chat).toContain("informational: Started an agent: slow 2 child");
    expect(chat.filter((l) => l.startsWith(">"))).toHaveLength(2);
    await spawn("esc echo child");
    await t.is("needs_input");
    expect((await t.card()).summary).toBe("Bash: echo child");
    await t.asks();
    t.type("y");
    await t.is("idle");
  });

  test("[start] a prompt that waits for nobody; Codex names itself to its provider, not this daemon", async () => {
    const t = await on.open();
    // Codex is still starting.
    expect(await t.send("right away")).toMatchObject({ httpStatus: 200, delivery: "submitted" });
    await on.read("right away");
    await t.is("idle");
    expect(new Set(on.model.asked.map((a) => a.originator))).toEqual(new Set(["codex-tui"]));
    // Not running: it starts with the prompt.
    t.type("/quit");
    await Bun.sleep(400);
    t.key("Enter");
    await t.is("exited");
    expect(await t.send("good morning")).toMatchObject({ delivery: "launched" });
    await on.read("good morning");
    await until(
      async () =>
        outline(await t.chat())
          .at(-1)
          ?.includes("good morning"),
      "its answer in the chat",
    );
    await t.is("idle");
    expect(outline(await t.chat()).filter((l) => l.startsWith(">"))).toEqual(["> right away", "> good morning"]);
    const copy = join(on.env.CCX_HOME, "codex/history", (await t.now()).activeSessionId as string);
    expect(existsSync(copy)).toBe(true);
    await t.delete();
    expect(existsSync(copy)).toBe(false);
  });
});

describe.skipIf(!codex)("a Codex that was not followed all the time", () => {
  test("bug 13: the daemon restarts in a turn, and is away for the end of another: each message once", async () => {
    const on = await startRealCodex(codex, "codex-follow");
    try {
      const t = await on.open({ prompt: "slow 5 one" });
      await t.shows("word4");
      await on.stopDaemon();
      await on.start();
      await t.is("working", 1000);
      await t.is("idle", 10_000);
      expect((await t.now()).unread?.text).toContain("word19");
      await t.send("slow 3 two");
      await t.is("working");
      await t.shows("word2");
      await on.stopDaemon();
      await Bun.sleep(4000);
      await on.start();
      await t.is("idle", 5000);
      expect((await t.now()).unread?.text).toContain("word11");
      await t.turn("three");
      const chat = await t.chat();
      expect(outline(chat)).toEqual([
        "> slow 5 one",
        expect.stringMatching(/^word0 .*word19 $/),
        "> slow 3 two",
        expect.stringMatching(/^word0 .*word11 $/),
        "> three",
        expect.stringContaining("Echo"),
      ]);
      expect(new Set(chat.map((m) => m.uuid)).size).toBe(chat.length);
    } finally {
      await on.close();
    }
  });

  test("asked while the daemon is away, and a server that dies: the thread says so, and opens again", async () => {
    const on = await startRealCodex(codex, "codex-lost");
    try {
      const t = await on.open();
      await t.turn("one");
      await t.send("esc echo away");
      await t.is("needs_input");
      await on.stopDaemon();
      await on.start();
      expect((await t.card(5000)).summary).toBe("Bash: echo away");
      expect((await t.now()).status).toBe("needs_input");
      await t.asks();
      t.type("y");
      await t.is("idle");

      await t.send("slow 9 cut");
      await t.is("working");
      await until(async () => outline(await t.chat()).at(-1) === "> slow 9 cut", "the prompt in the chat");
      process.kill(on.serverPid(t.id) as number, "SIGKILL");
      await t.is("needs_input", 8000);
      expect((await t.now()).pendingInput?.text).toContain("open the thread again");
      t.key("C-c");
      await Bun.sleep(300);
      t.key("C-c");
      await t.is("exited");
      expect((await t.now()).pendingInput).toBeUndefined();
      await on.api("POST", `/v1/threads/${t.id}/open`);
      await t.turn("two");
      const said = outline(await t.chat()).filter((l) => l.startsWith(">"));
      expect(said).toEqual(["> one", "> esc echo away", "> slow 9 cut", expect.any(String), "> two"]);

      // The same while the daemon is away.
      await t.send("slow 9 again");
      await t.is("working");
      await on.stopDaemon();
      process.kill(on.serverPid(t.id) as number, "SIGKILL");
      await on.start();
      await t.is("needs_input", 8000);
      expect((await t.now()).pendingInput?.text).toContain("open the thread again");
      const refused = await t.send("hello?");
      expect(refused.error?.message).not.toContain("try again in a moment");
    } finally {
      await on.close();
    }
  });

  test("bug 26: a question before anything else: the thread waits for the user, then its prompt runs", async () => {
    const on = await startRealCodex(codex, "codex-asks", { trusted: false });
    try {
      const t = await on.open({ prompt: "after the question" });
      await t.shows(/trust/i);
      await t.is("needs_input", 10_000);
      expect((await t.now()).pendingInput?.text).toBe(
        "A question before it starts, usually whether you trust this folder",
      );
      const refused = await t.send("another");
      expect(refused.httpStatus).toBe(409);
      expect(refused.error?.message).toContain("waiting for an answer");
      t.key("Enter");
      await until(async () => (await t.chat()).length === 2, "the prompt and its answer in the chat");
      await t.is("idle");
      expect((await t.now()).pendingInput).toBeUndefined();
      expect(outline(await t.chat())[0]).toBe("> after the question");
    } finally {
      await on.close();
    }
  });
});
