/**
 * Settings → Claude and pasted prompts with the real Claude Code (opt-in, see claude-turns.test.ts):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-permissions.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { StateSnapshot, TranscriptPage } from "@ccx/protocol";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(90_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("what Claude asks", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "perms");
  });
  afterAll(() => on?.close());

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
