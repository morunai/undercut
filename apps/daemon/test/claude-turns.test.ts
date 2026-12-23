/**
 * Turn status with the real Claude Code (opt-in: it needs the program, and what it draws and which hooks it runs change
 * between versions; fixtures/real-claude.ts keeps it apart from everything of the user's):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-turns.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(60_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("turn status with the real Claude Code", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "turns");
  });
  afterAll(() => on?.close());
  const open = () => on.open();
  const read = (text: string) => on.read(text);

  test("Esc in the terminal, or Stop: idle within 2 s, during text, a tool and before any output", async () => {
    const t = await open();
    for (const what of ["do:slow", "do:sleep", "do:hang"]) {
      for (const stop of [() => t.key("Escape"), t.stop]) {
        await t.send(what);
        await t.is("working");
        await Bun.sleep(1200);
        await stop();
        await t.is("idle", 2000);
        await t.quiet();
        await Bun.sleep(400);
        // Stopped before any output, Claude Code puts the prompt back; after Stop the box is free for the next one.
        if (stop !== t.stop) t.key("C-u");
      }
    }
    await t.stop();
    expect(t.statuses().at(-1)).toBe("idle");
  });

  test("a queued prompt: working through both replies, one message, also when it is read mid-turn", async () => {
    const t = await open();
    for (const first of ["do:slow", "do:sleep"]) {
      const from = Date.now();
      await t.send(first);
      await t.is("working");
      await Bun.sleep(1000);
      const text = `do:slow after ${first.slice(3)}`;
      expect((await t.send(text, { whileWorking: "queue" })).delivery).toBe("queued");
      await read(text);
      await Bun.sleep(2000);
      expect(t.statuses(from)).toEqual(["working"]);
      await t.is("idle");
      await Bun.sleep(800);
      expect(t.statuses(from)).toEqual(["working", "idle"]);
      expect((await t.said()).filter((m) => m.includes(text))).toEqual([text]);
    }
  });

  test("send now, and Stop with a queued prompt: Claude reads it at once and stays working", async () => {
    const t = await open();
    await t.send("do:slow");
    await t.is("working");
    await Bun.sleep(1000);
    expect((await t.send("do:slow now", { whileWorking: "interrupt" })).delivery).toBe("submitted");
    await read("do:slow now");
    await Bun.sleep(1000);
    await t.send("do:slow later", { whileWorking: "queue" });
    await t.stop();
    await read("do:slow later");
    await Bun.sleep(1500);
    expect(t.statuses().at(-1)).toBe("working");
    await t.is("idle");
  });

  test("a permission dialog: Stop and prompts are refused and it stays; Esc in the terminal ends the turn", async () => {
    const t = await open();
    await t.send("do:ask");
    await t.is("needs_input");
    await until(() => t.screen().includes("Do you want to proceed?"), "the dialog");
    expect((await t.stop()).httpStatus).toBe(409);
    expect((await t.send("x", { whileWorking: "interrupt" })).httpStatus).toBe(409);
    expect(t.screen()).toContain("Do you want to proceed?");
    t.key("Escape");
    await t.is("idle", 5000);
  });
});
