/**
 * Settings → Claude and pasted prompts with the real Claude Code (opt-in, see claude-turns.test.ts):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-permissions.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { StateSnapshot, Thread, TranscriptPage } from "@ccx/protocol";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(90_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("what Claude asks", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "perms");
  });
  afterAll(() => on?.close());

  test("⇧Tab takes one thread to bypass, also a claude typed in a terminal; the others keep asking", async () => {
    await on.api("PUT", "/v1/settings/claude", { skipPermissions: false, skipLastChecks: true, offerBypass: true });
    const { thread } = await on.api<{ thread: Thread }>("POST", "/v1/threads", {
      projectId: on.projectId,
      kind: "terminal",
    });
    const typed = on.thread(thread.id, thread.tmuxPaneId as string);
    await Bun.sleep(1000);
    typed.type("claude");
    typed.key("Enter");
    await typed.ready();
    const other = await on.open();
    for (const t of [await on.open(), typed]) {
      expect(t.screen()).not.toContain("bypass permissions on");
      for (let i = 0; i < 6 && !t.screen().includes("bypass permissions on"); i++) {
        t.key("BTab");
        await Bun.sleep(400);
      }
      expect(t.screen()).toContain("bypass permissions on");
      const from = Date.now();
      await t.turn("do:ask");
      await t.turn("do:danger");
      expect(t.statuses(from)).not.toContain("needs_input");
    }
    await other.send("do:ask");
    await other.is("needs_input");
    other.key("Escape");
    await other.is("idle");
  });

  test("with prompts skipped a command runs unasked, in threads started from then on", async () => {
    const before = await on.open();
    const put = await on.api("PUT", "/v1/settings/claude", { skipPermissions: true, skipLastChecks: true });
    expect(put.httpStatus).toBe(200);
    const after = await on.open();
    expect(after.screen()).toContain("bypass permissions on");
    await after.send("do:ask");
    await after.is("idle");
    expect(after.statuses()).not.toContain("needs_input");
    await before.send("do:ask");
    await before.is("needs_input");
    const { permissions } = await on.api<StateSnapshot>("GET", "/v1/state");
    expect(permissions.filter((p) => p.status === "pending").map((p) => p.threadId)).toEqual([before.id]);
  });

  // The commands do nothing: `false` comes first, and the folder does not exist.
  test("what Claude checks last asks with the first switch alone, and runs unasked with both; a question still asks", async () => {
    const set = (skipLastChecks: boolean) =>
      on.api("PUT", "/v1/settings/claude", { skipPermissions: true, skipLastChecks });
    await set(false);
    const t = await on.open();
    await t.send("do:danger");
    await t.is("needs_input");
    await until(() => t.screen().includes("Dangerous rm operation"), "the question on screen");
    t.key("Escape");
    await t.is("idle");
    // Shell syntax its checks cannot read.
    await t.send("do:odd");
    await t.is("needs_input");
    t.key("Escape");
    await t.is("idle");
    await set(true);
    const from = Date.now();
    for (const prompt of ["do:danger", "do:odd"]) {
      await t.turn(prompt);
      expect(on.model.asked.at(-1)).toContain("Exit code 1");
    }
    expect(t.statuses(from)).not.toContain("needs_input");
    await t.send("do:choose");
    await t.is("needs_input");

    // One typed in a terminal, started without prompts by hand.
    const body = { projectId: on.projectId, kind: "terminal" };
    const { thread } = await on.api<{ thread: Thread }>("POST", "/v1/threads", body);
    const typed = on.thread(thread.id, thread.tmuxPaneId as string);
    await Bun.sleep(1000);
    typed.type("claude --dangerously-skip-permissions");
    typed.key("Enter");
    await typed.ready();
    const at = Date.now();
    await typed.turn("do:danger");
    expect(typed.statuses(at)).not.toContain("needs_input");
  });

  test("a prompt of several lines comes back as it was written", async () => {
    const t = await on.open();
    const text = "one\ntwo\n\nfour\nfive\n/tmp/Photo.jpg";
    await t.send(text);
    let said: string | undefined;
    await until(async () => {
      const page = await on.api<TranscriptPage>("GET", `/v1/threads/${t.id}/transcript`);
      const m = page.messages?.find((m) => m.kind === "user");
      said = m?.kind === "user" ? m.text : undefined;
      return said;
    }, "the message");
    expect(said).toBe(text);
  });
});
