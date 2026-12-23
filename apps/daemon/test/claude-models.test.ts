/**
 * Model and effort through the picker of the real Claude Code (opt-in, see claude-turns.test.ts):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-models.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ClaudeModel } from "@ccx/protocol";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(90_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";
const MORE = ["opus-5-5", "sonnet-5-5", "fable-5-1", "haiku-4-5", "sonnet-5", "opus-5", "fable-5", "opus-4-8"];

describe.skipIf(!claude)("an account with more models than the picker shows at once", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "models", { moreModels: MORE.map((m) => `claude-${m}`) });
  });
  afterAll(() => on?.close());

  test("effort, and a model below what is in sight", async () => {
    const { models } = await on.api<{ models: ClaudeModel[] }>("GET", "/v1/models");
    expect(models.length).toBeGreaterThan(10);
    const t = await on.open();
    const choose = (body: object) => on.api("POST", `/v1/threads/${t.id}/model`, body);
    for (const effort of ["low", "max"]) {
      expect(await choose({ effort })).toEqual({ httpStatus: 200, applied: true });
      await until(() => on.phone.statusline(t.id)?.effort === effort, `${effort} in the apps`);
    }
    const last = models.at(-1) as ClaudeModel;
    expect(await choose({ model: last.id })).toEqual({ httpStatus: 200, applied: true });
    await until(() => on.phone.statusline(t.id)?.modelId === last.modelId, "the model in the apps");
  });
});
