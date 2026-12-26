/**
 * What Codex asks, answered in an app and in its terminal, with the real Codex against the local model (opt-in, see
 * codex-contract.test.ts):
 *
 *   bun run check:codex
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { outline, type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(90_000);
const codex = process.env.CCX_TEST_CODEX ?? "";
const BOX = "Implement this plan?";

type RealThread = Awaited<ReturnType<RealCodex["open"]>>;

describe.skipIf(!codex)("what Codex asks", () => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, "codex-answers", {
      // Every change to a file is asked about.
      settings: ['sandbox_mode = "read-only"', 'approval_policy = "on-request"'],
      tables: [
        "[mcp_servers.echo]",
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(join(import.meta.dir, "fixtures/echo-mcp.ts"))}]`,
      ],
    });
  });
  afterAll(async () => {
    await on?.close();
    expect(on?.left() ?? []).toEqual([]);
  });

  /** What the user said, in the chat. */
  const said = async (t: RealThread) =>
    outline(await t.chat())
      .filter((l) => l.startsWith("> "))
      .map((l) => l.slice(2));
  const plan = async (t: RealThread) => {
    await t.send("/plan", { asCommand: true });
    await t.shows("Plan mode");
  };

  test.concurrent("[approval] a command, from an app: yes, no, and no with words that Codex reads in the same turn", async () => {
    const t = await on.open();
    await t.send("esc echo outside");
    const yes = await t.card();
    expect(yes).toMatchObject({
      toolName: "Bash",
      toolInput: { command: "echo outside", description: "May this run outside the sandbox?" },
    });
    expect(yes.expiresAt - yes.createdAt).toBeGreaterThan(3600_000);
    expect(await t.now()).toMatchObject({ status: "needs_input" });
    expect((await t.now()).pendingInput).toBeUndefined();
    await t.shows("Would you like to run");
    expect((await t.answer(yes, { decision: "allow" })).httpStatus).toBe(200);
    await t.is("idle");
    expect(t.screen()).not.toContain("Would you like to run");
    expect(outline(await t.chat()).slice(1, 3)).toEqual(['Bash {"command":"echo outside"}', "= outside"]);
    expect(t.statuses()).toEqual(["working", "needs_input", "working", "idle"]);

    await t.send("esc echo never");
    await t.answer(await t.card(), { decision: "deny" });
    await t.is("idle");
    expect(outline(await t.chat()).at(-2)).toBe("= error Declined.");

    await t.send("esc echo wrong");
    await t.answer(await t.card(), { decision: "deny", message: "use the other one" });
    await on.read("use the other one");
    await t.is("idle");
    expect(t.statuses().filter((s) => s === "idle")).toHaveLength(3);
  });

  test.concurrent("bug 14: answered in the terminal, the card is gone; Stop takes it away too", async () => {
    const t = await on.open();
    await t.send("esc echo there");
    const card = await t.card();
    await t.asks();
    t.type("y");
    await t.is("idle");
    expect(t.outcome(card)).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
    expect((await t.answer(card, { decision: "allow" })).httpStatus).toBe(410);
    await t.send("esc echo stop");
    const second = await t.card();
    await t.stop();
    await t.is("idle", 2000);
    expect(t.outcome(second)?.status).toBe("cancelled");
  });

  test.concurrent("[approval] a patch shows its change; no, then yes", async () => {
    const t = await on.open();
    const file = join(on.repo, "hello.txt");
    await t.send("patch");
    const no = await t.card();
    expect(no).toMatchObject({ toolName: "Write", toolInput: { file_path: file, content: "hi\n" } });
    await t.answer(no, { decision: "deny" });
    await t.is("idle");
    expect(existsSync(file)).toBe(false);
    await t.send("patch");
    await t.answer(await t.card(), { decision: "allow" });
    await t.is("idle");
    expect(existsSync(file)).toBe(true);
  });

  test.concurrent("[approval] a tool of the user's own MCP server", async () => {
    const t = await on.open();
    await t.send('tool mcp__echo/say {"text":"one"}');
    const card = await t.card();
    expect(card).toMatchObject({ toolName: "mcp__echo__say", toolInput: { text: "one" } });
    await t.answer(card, { decision: "allow" });
    await t.is("idle");
    expect(outline(await t.chat())[2]).toBe("= said one");
    await t.send('tool mcp__echo/say {"text":"two"}');
    await t.answer(await t.card(), { decision: "deny" });
    await t.is("idle");
    expect(outline(await t.chat()).at(-2)).toStartWith("= error user rejected");
  });

  test.concurrent("[approval] of an agent of its own, after the main turn is over", async () => {
    const t = await on.open();
    await t.send('tool multi_agent_v1/spawn_agent {"message":"esc echo child","agent_type":"default"}');
    const card = await t.card();
    expect(card.summary).toBe("Bash: echo child");
    await until(
      async () =>
        outline(await t.chat())
          .at(-1)
          ?.startsWith("Done"),
      "the end of the main turn",
    );
    await t.is("needs_input");
    await t.answer(card, { decision: "allow" });
    await until(() => on.model.asked.some((a) => a.user === "esc echo child" && a.body.includes("child\\n")), "it ran");
    await t.is("idle");
  });

  test.concurrent("[question] answered in an app, with words of one's own, not at all, and in the terminal", async () => {
    const t = await on.open();
    await plan(t);
    const last = async () => outline(await t.chat()).at(-1);
    await t.send("askq");
    const card = await t.card();
    expect(card).toMatchObject({
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [{ question: "Which color?", options: [{ label: "Red (Recommended)" }, { label: "Blue" }] }],
      },
    });
    expect((await t.answer(card, { decision: "allow" })).httpStatus).toBe(400);
    await t.answer(card, { decision: "allow", answers: { "Which color?": "Blue" } });
    await t.is("idle");
    expect(await last()).toContain('{\\"color\\":{\\"answers\\":[\\"Blue\\"]}}');
    expect(outline(await t.chat())[2]).toBe('= "Which color?"="Blue"');
    await t.send("askq");
    await t.answer(await t.card(), { decision: "allow", answers: { "Which color?": "xanh lá đậm" } });
    await t.is("idle");
    expect(await last()).toContain("xanh lá đậm");
    await t.send("askq");
    await t.answer(await t.card(), { decision: "deny" });
    await t.is("idle");
    expect(await last()).toContain('{\\"answers\\":{}}');
    await t.send("askq");
    const there = await t.card();
    await t.shows("enter to submit answer");
    t.key("Enter");
    await t.is("idle");
    expect(await last()).toContain("Red");
    expect(t.outcome(there)?.status).toBe("cancelled");
  });

  test.concurrent("bug 6: a plan approved in an app: the terminal asks no more, and one turn implements it", async () => {
    const t = await on.open();
    await plan(t);
    await t.send("pp");
    const card = await t.card();
    expect(card).toMatchObject({ toolName: "ExitPlanMode", toolInput: { plan: "# Test plan\n- step A\n- step B\n" } });
    expect((await t.now()).unread).toBeUndefined();
    expect(t.screen()).toContain(BOX);
    expect((await t.now()).permissionMode).toBe("plan");
    expect((await t.answer(card, { decision: "allow" })).httpStatus).toBe(200);
    await until(async () => (await said(t)).includes("Implement the plan."), "it is implemented");
    await t.is("idle");
    expect((await t.now()).permissionMode).toBeUndefined();
    await t.send("/plan", { asCommand: true });
    await until(async () => (await t.now()).permissionMode === "plan", "the mode", 3000);
    t.key("BTab");
    await until(async () => (await t.now()).permissionMode === undefined, "the usual mode", 3000);
    expect(t.screen()).not.toContain(BOX);
    // Whoever comes to the terminal now and presses Enter begins nothing.
    t.key("Enter");
    await Bun.sleep(1500);
    expect(await said(t)).toEqual(["pp", "Implement the plan."]);
    expect(t.statuses().slice(-2)).toEqual(["working", "idle"]);
    expect(t.screen()).not.toContain("Plan mode (");
  });

  test.concurrent("bug 6: something else said from an app while the terminal asks about a plan", async () => {
    const t = await on.open();
    await plan(t);
    await t.send("pp");
    // No, with words: Codex goes on planning.
    await t.answer(await t.card(), { decision: "deny", message: "pp again with a step C" });
    await until(async () => (await said(t)).length === 2, "the words");
    // A prompt answers it too.
    const second = await t.card();
    expect(await t.send("one more thing")).toMatchObject({ delivery: "submitted" });
    await on.read("one more thing");
    expect(t.outcome(second)?.status).toBe("cancelled");
    await t.is("idle");
    await t.shows("Plan mode (");
    // No without words, and Stop: nothing begins.
    for (const no of [
      async () => void (await t.answer(await t.card(), { decision: "deny" })),
      async () => void (await t.stop()),
    ]) {
      await t.send("pp");
      await t.card();
      await no();
      await t.is("idle", 3000);
      expect(t.screen()).not.toContain(BOX);
    }
    t.key("Enter");
    await Bun.sleep(1000);
    expect(await said(t)).toEqual(["pp", "pp again with a step C", "one more thing", "pp", "pp"]);
  });

  test.concurrent("[plan] answered in the terminal: yes and no", async () => {
    const t = await on.open();
    await plan(t);
    await t.send("pp");
    const no = await t.card();
    t.key("Escape");
    await t.is("idle", 4000);
    expect(t.outcome(no)?.status).toBe("cancelled");
    await t.send("pp");
    const yes = await t.card();
    t.key("Enter");
    await until(async () => (await said(t)).at(-1) === "Implement the plan.", "it is implemented");
    await t.is("idle");
    expect(t.outcome(yes)?.status).toBe("cancelled");
  });
});

describe.skipIf(!codex)("asked while the daemon was away", () => {
  test("a command, a patch and a plan have a card again, and the answers count", async () => {
    const settings = ['model_reasoning_effort = "high"', 'sandbox_mode = "read-only"'];
    const on = await startRealCodex(codex, "codex-asked", { settings });
    try {
      const t = await on.open();
      await t.send("esc echo away");
      const old = await t.card();
      const patch = await on.open();
      await patch.send("patch");
      await patch.card();
      const p = await on.open();
      await p.send("/plan", { asCommand: true });
      await p.shows("Plan mode");
      await p.send("pp");
      await p.card();
      await on.stopDaemon();
      await on.start();
      const card = await t.card(8000);
      expect(card.id).not.toBe(old.id);
      await t.answer(card, { decision: "allow" });
      await t.is("idle");
      expect(outline(await t.chat())).toContain("= away");
      const change = await patch.card(8000);
      expect(change).toMatchObject({ toolName: "Write", toolInput: { content: "hi\n" } });
      await patch.answer(change, { decision: "allow" });
      await patch.is("idle");
      expect(existsSync(join(on.repo, "hello.txt"))).toBe(true);
      await p.answer(await p.card(8000), { decision: "allow" });
      await on.read("Implement the plan.");
      await p.is("idle");
      // Plan mode has an effort of its own; after it the user's setting is back.
      const asked = on.model.asked.find((a) => a.user === "Implement the plan.");
      expect(/"effort":"(\w+)"/.exec(asked?.body ?? "")?.[1]).toBe("high");
    } finally {
      await on.close();
    }
  });
});
