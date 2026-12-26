/** The text of a handoff as the real Codex takes it, against the local model: `bun run check:codex`. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TranscriptMessage } from "@ccx/protocol";
import { buildHandoff } from "../src/handoff/build";
import { type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(60_000);
const codex = process.env.CCX_TEST_CODEX ?? "";

describe.skipIf(!codex)("a handoff to the real Codex", () => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, "codex-handoff");
    const skill = join(on.root, ".codex/skills/paint-cats");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: paint-cats\ndescription: Makes images\n---\nTHE_SKILL_ITSELF\n");
  });
  afterAll(() => on?.close());

  /** What the model was asked by a new thread with this prompt. */
  async function asked(prompt: string, sign: string) {
    const t = await on.open({ prompt });
    const find = () => on.model.asked.find((a) => a.user.includes(sign));
    await until(find, sign);
    await until(async () => (await t.chat()).some((m) => m.kind === "user"), "its first message");
    const chat = await t.chat();
    await t.delete();
    return { ...find(), chat } as { user: string; body: string; chat: TranscriptMessage[] };
  }

  test("arrives whole as the first message, and a $name in it starts no skill", async () => {
    // What it would do as it was said.
    expect((await asked("SIGN-1 > `$paint-cats`", "SIGN-1")).body).toContain("THE_SKILL_ITSELF");

    const said = "SIGN-2 Use $paint-cats, or `$paint-cats`:\n```\n$paint-cats two\n```\n";
    const message = { uuid: "u", sessionId: "s", ts: 1 };
    const { text } = buildHandoff({
      from: "claude",
      to: "codex",
      note: "and $paint-cats",
      messages: [
        { ...message, kind: "user", text: said },
        { ...message, kind: "assistant_text", text: "Tiếng Việt 🙏 ".repeat(600) },
      ],
    });
    const got = await asked(text, "SIGN-2");
    expect(got.user).toBe(text);
    expect(got.body).not.toContain("THE_SKILL_ITSELF");
    expect(got.chat.find((m) => m.kind === "user")).toMatchObject({ text });
  });
});
