/**
 * Answers from a client to what the real Claude Code asks (opt-in, see claude-turns.test.ts):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-answers.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { PermissionRequest, StateSnapshot } from "@ccx/protocol";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(90_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("answers from a client", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "answers");
  });
  afterAll(() => on?.close());

  async function asked(threadId: string): Promise<PermissionRequest> {
    let found: PermissionRequest | undefined;
    await until(async () => {
      const { permissions } = await on.api<StateSnapshot>("GET", "/v1/state");
      found = permissions.find((p) => p.threadId === threadId && p.status === "pending");
      return found;
    }, "the request");
    return found as PermissionRequest;
  }
  const decide = (p: PermissionRequest, body: object) =>
    on.api("POST", `/v1/permissions/${p.id}`, { threadId: p.threadId, inputDigest: p.inputDigest, ...body });

  test.concurrent("a question: the options chosen and words of one's own reach Claude, the dialog closes", async () => {
    const t = await on.open();
    await t.send("do:choose");
    await t.is("needs_input");
    await until(() => t.screen().includes("Which database?"), "the question on screen");
    const p = await asked(t.id);
    expect(p.toolName).toBe("AskUserQuestion");
    expect((await decide(p, { decision: "allow" })).httpStatus).toBe(400);
    expect((await asked(t.id)).id).toBe(p.id);
    const answers = { "Which database?": "DuckDB, in memory", "Which checks should run?": "Lint, Types" };
    expect((await decide(p, { decision: "allow", answers })).httpStatus).toBe(200);
    await t.is("idle");
    expect(on.model.asked.find((a) => a.includes("DuckDB, in memory"))).toContain("Lint, Types");
    expect(t.screen()).toMatch(/^❯\s*$/m);
  });

  test.concurrent("a question answered in the terminal is not asked on the clients any more", async () => {
    const t = await on.open();
    await t.send("do:choose");
    await t.is("needs_input");
    await until(() => t.screen().includes("Which database?"), "the question on screen");
    await asked(t.id);
    await Bun.sleep(700);
    // SQLite; then Lint, on to Submit, and Submit.
    for (const key of ["2", "1", "Right", "Enter"]) {
      t.key(key);
      await Bun.sleep(600);
    }
    await until(async () => {
      const { permissions } = await on.api<StateSnapshot>("GET", "/v1/state");
      return !permissions.some((p) => p.threadId === t.id && p.status === "pending");
    }, "the request is gone").catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    // Not only when the turn ends: Claude still writes, and an answer from a phone would go nowhere.
    expect(t.statuses().at(-1)).toBe("working");
    await t.is("idle");
  });

  test.concurrent("a plan: Approve goes on with it", async () => {
    const t = await on.open();
    for (let i = 0; i < 4 && !t.screen().includes("plan mode on"); i++) {
      t.key("BTab");
      await Bun.sleep(700);
    }
    expect(t.screen()).toContain("plan mode on");
    await t.send("do:plan");
    await t.is("needs_input");
    const p = await asked(t.id);
    expect(p.toolName).toBe("ExitPlanMode");
    await until(() => t.screen().includes("Would you like to proceed?"), "the plan on screen");
    expect((await decide(p, { decision: "allow" })).httpStatus).toBe(200);
    await t.is("idle");
    expect(t.screen()).toContain("Approved Claude's plan");
    expect(t.screen()).not.toContain("plan mode on");
  });
});
