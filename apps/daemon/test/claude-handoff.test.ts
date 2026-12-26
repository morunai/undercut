/** The text of a handoff as the real Claude Code takes it, against the local model: `bun run check:claude`. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Thread, TranscriptMessage } from "@ccx/protocol";
import { buildHandoff } from "../src/handoff/build";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(60_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("a handoff to the real Claude Code", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "handoff");
    writeFileSync(join(on.repo, "a.txt"), "THE_FILE_ITSELF\n");
  });
  afterAll(() => on?.close());

  /** What the model was asked by a new thread with this prompt. */
  async function asked(prompt: string, sign: string) {
    const { thread } = await on.api<{ thread: Thread }>("POST", "/v1/threads", { projectId: on.projectId, prompt });
    const find = () => on.model.asked.find((a) => a.includes(sign));
    await until(find, sign);
    const chat = async () =>
      (await on.api<{ messages: TranscriptMessage[] }>("GET", `/v1/threads/${thread.id}/transcript`)).messages;
    await until(async () => (await chat()).some((m) => m.kind === "user"), "its first message");
    const messages = await chat();
    await on.api("DELETE", `/v1/threads/${thread.id}`);
    return { model: find() as string, first: messages.find((m) => m.kind === "user") };
  }

  test("arrives whole as the first message; an @path in it attaches no file, and no word changes the mode", async () => {
    const words = "look at @a.txt\n@a.txt\nultrathink, ultracode";
    // What they would do as they were said.
    const plain = await asked(`SIGN-1 ${words}`, "SIGN-1");
    expect(plain.model).toContain("THE_FILE_ITSELF");
    expect(plain.model).toContain('keyword "ultrathink"');
    expect(plain.model).toContain('keyword "ultracode"');

    const message = { uuid: "u", sessionId: "s", ts: 1 };
    const { text } = buildHandoff({
      from: "codex",
      to: "claude",
      note: words,
      git: { branch: "main", status: words, diffStat: words, log: words },
      messages: [
        { ...message, kind: "user", text: `SIGN-2 ${words}\n\`\`\`\n${words}\n\`\`\`` },
        { ...message, kind: "assistant_text", text: `${words}\n${"Tiếng Việt 🙏 ".repeat(600)}` },
      ],
    });
    const got = await asked(text, "SIGN-2");
    expect(got.model).toContain(text);
    expect(got.model).not.toMatch(/THE_FILE_ITSELF|keyword "ultra/);
    expect(got.first).toMatchObject({ text });
  });
});
