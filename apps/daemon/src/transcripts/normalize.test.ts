import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TranscriptMessageOf } from "@ccx/protocol";
import type { TaskNotification } from "../interfaces";
import {
  DefaultTranscriptNormalizer,
  exitCodeFromSummary,
  type NormalizedLineEx,
  notificationKey,
  parseTaskNotifications,
} from "./normalize";
import { AGENTS, ASLUG, BASIC, fixturePath, POC_FIXTURES, SLUG, SUB, SUBSLUG } from "./test-helpers";

function lines(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

function normalizeFile(path: string, sessionId: string, agentId?: string) {
  const logs: string[] = [];
  const n = new DefaultTranscriptNormalizer({ log: (m) => logs.push(m) });
  const ctx = agentId ? { sessionId, agentId } : { sessionId };
  const out: NormalizedLineEx[] = lines(path).map((l) => n.normalizeLine(l, ctx));
  return { out, logs, messages: out.flatMap((o) => o.messages), notifications: out.flatMap((o) => o.notifications) };
}

describe("normalizer on the basic fixture", () => {
  const { out, logs, messages } = normalizeFile(fixturePath(SLUG, `${BASIC}.jsonl`), BASIC);
  const byUuid = (u: string) => messages.filter((m) => m.uuid === u);

  test("message kinds per line", () => {
    expect(byUuid("b-u1")).toEqual([
      { kind: "user", uuid: "b-u1", sessionId: BASIC, ts: Date.parse("2026-12-13T10:00:02.000Z"), text: "Say hi" },
    ]);
    expect(byUuid("b-a1t")[0]).toMatchObject({
      kind: "thinking",
      text: "[redacted]",
      durationMs: 812,
      messageId: "msg_b1",
    });
    expect(byUuid("b-a1")[0]).toMatchObject({
      kind: "assistant_text",
      text: "Hi!",
      model: "claude-haiku-5-5",
      parentUuid: "b-a1t",
    });
    expect(byUuid("b-s1")[0]).toMatchObject({ kind: "system", subtype: "turn_duration", durationMs: 1500 });
    expect(byUuid("b-s1h")).toEqual([]); // stop_hook_summary is hidden
    expect(byUuid("b-u2r")[0]).toMatchObject({ kind: "user", text: "List files instead", imageCount: 1 });
    expect(byUuid("b-a3")[0]).toMatchObject({
      kind: "tool_use",
      toolUseId: "toolu_b_ls",
      name: "Bash",
      input: { command: "ls", description: "List files" },
    });
    expect(byUuid("b-r3")[0]).toEqual({
      kind: "tool_result",
      uuid: "b-r3",
      parentUuid: "b-a3",
      sessionId: BASIC,
      ts: expect.any(Number),
      toolUseId: "toolu_b_ls",
      content: "README.md\nsrc",
      isError: false,
    });
    expect(byUuid("b-lc")[0]).toMatchObject({ kind: "local_command", command: "/model haiku" });
    expect(byUuid("b-lc2")[0]).toMatchObject({ kind: "local_command", output: "Set model to haiku" });
    expect(byUuid("b-meta")).toEqual([]); // isMeta caveat
    expect(byUuid("b-peer")[0]).toMatchObject({
      kind: "agent_message",
      fromAgentId: "a1234567890abcdef",
      text: "Handing back: done",
    });
    expect(byUuid("b-err")[0]).toMatchObject({ kind: "system", subtype: "api_error", text: "API Error: overloaded" });
    expect(byUuid("b-info")[0]).toMatchObject({ kind: "system", subtype: "informational", text: "Context low" });
    expect(byUuid("b-weird")).toEqual([]);
  });

  test("meta: titles, permission mode, last prompt", () => {
    const meta = out.flatMap((o) => o.meta);
    expect(meta).toContainEqual({ kind: "permission_mode", mode: "default" });
    expect(meta).toContainEqual({ kind: "title", source: "ai-title", title: "Greeting and file listing" });
    expect(meta).toContainEqual({ kind: "title", source: "custom-title", title: "My basic thread" });
    expect(meta).toContainEqual({ kind: "last_prompt", leafUuid: "b-a5" });
  });

  test("D22: the literal tag in api-request-shape / prompt_snapshot is never a notification", () => {
    expect(out.flatMap((o) => o.notifications)).toEqual([]);
    expect(messages.some((m) => m.kind === "task_notification")).toBe(false);
  });

  test("chain links for every line with a uuid, including non-message lines", () => {
    expect(out.find((o) => o.chain?.uuid === "b-att1")?.chain).toEqual({ uuid: "b-att1", parentUuid: "b-u1" });
    expect(out.find((o) => o.chain?.uuid === "b-x1")?.chain).toEqual({ uuid: "b-x1", parentUuid: "b-a4" });
  });

  test("unknown types/subtypes are logged once and skipped (D24)", () => {
    expect(logs.filter((l) => l.includes("brand-new-type"))).toHaveLength(1);
    expect(logs.filter((l) => l.includes("some_future_subtype"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("api-request-shape"))).toBe(false);
  });
});

describe("notifications (D22)", () => {
  test("queue-operation enqueue, queued_command attachment and user line all parse; same dedupe key", () => {
    const { out } = normalizeFile(fixturePath(SUBSLUG, `${SUB}.jsonl`), SUB);
    const all = out.flatMap((o) => o.notifications);
    const agentOnes = all.filter((n) => n.taskId === "af89cd99071b6f6ab");
    expect(agentOnes.length).toBe(2); // enqueue + user line
    expect(new Set(agentOnes.map(notificationKey)).size).toBe(1);
    expect(agentOnes[0]).toEqual({
      taskId: "af89cd99071b6f6ab",
      toolUseId: "toolu_011EdeJ3EVh9KV1xwzFpW2Vt",
      status: "completed",
      summary: 'Agent "pong check" finished',
      result: "PONG",
      outputFile: expect.stringContaining("/tasks/af89cd99071b6f6ab.output"),
      usage: { subagentTokens: 35453, toolUses: 1, durationMs: 5572 },
    });
    const shell = all.find((n) => n.taskId === "bvyysqwcd") as TaskNotification;
    expect(exitCodeFromSummary(shell.summary)).toBe(0);
    // Claude Code 2.1.357, and a label that talks about one.
    expect(exitCodeFromSummary('Background command "Wait" failed with exit code 3')).toBe(3);
    expect(exitCodeFromSummary('Background command "say exit code 5" was stopped')).toBeUndefined();
    // only the user line (with a uuid) becomes a message
    const msgs = out.flatMap((o) => o.messages).filter((m) => m.kind === "task_notification");
    expect(msgs.map((m) => (m as { taskId: string }).taskId)).toEqual(["af89cd99071b6f6ab", "bvyysqwcd"]);
  });

  test("toolUseResult facts: async agent and background shell", () => {
    const { out } = normalizeFile(fixturePath(SUBSLUG, `${SUB}.jsonl`), SUB);
    const facts = out.flatMap((o) => o.toolResults);
    expect(facts).toContainEqual(
      expect.objectContaining({
        toolUseId: "toolu_011EdeJ3EVh9KV1xwzFpW2Vt",
        status: "async_launched",
        agentId: "af89cd99071b6f6ab",
      }),
    );
    expect(facts).toContainEqual(
      expect.objectContaining({
        toolUseId: "toolu_01G5wAC5E1D4uUz3ssy4FvuC",
        backgroundTaskId: "bvyysqwcd",
        backgroundOutputPath: expect.stringContaining("bvyysqwcd.output"),
      }),
    );
    const msg = out
      .flatMap((o) => o.messages)
      .find((m) => m.kind === "tool_result" && m.toolUseId === "toolu_011EdeJ3EVh9KV1xwzFpW2Vt");
    expect(msg).toMatchObject({ launchedAgentId: "af89cd99071b6f6ab", resultStatus: "async_launched" });
  });

  test("a subagent's background shell: the ids come from the result's text (no toolUseResult there)", () => {
    const n = new DefaultTranscriptNormalizer();
    const fact = (content: string, extra: object = {}) =>
      n.normalizeLine(
        {
          type: "user",
          uuid: "u1",
          sessionId: "s1",
          agentId: "a1",
          isSidechain: true,
          timestamp: "2026-12-21T12:00:00.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content, ...extra }] },
        },
        { sessionId: "s1", agentId: "a1" },
      ).toolResults[0];
    const text =
      "Command running in background with ID: b0y0wfcy0. Output is being written to: /tmp/a b/tasks/b0y0wfcy0.output. If it exits";
    expect(fact(text)).toMatchObject({
      backgroundTaskId: "b0y0wfcy0",
      backgroundOutputPath: "/tmp/a b/tasks/b0y0wfcy0.output",
    });
    expect(fact(`log: ${text}`)?.backgroundTaskId).toBeUndefined();
    const elsewhere =
      "Command running in background with ID: x1. Output is being written to: /Volumes/share/a.output. If";
    expect(fact(elsewhere)?.backgroundOutputPath).toBeUndefined();
    expect(fact(text, { is_error: true })?.backgroundTaskId).toBeUndefined();
  });

  test("synthetic agents fixture: forked status, killed shell via queued_command + user line", () => {
    const { out, messages } = normalizeFile(fixturePath(ASLUG, `${AGENTS}.jsonl`), AGENTS);
    expect(out.flatMap((o) => o.toolResults).find((f) => f.toolUseId === "toolu_d_agent")?.status).toBe("forked");
    const n = out.flatMap((o) => o.notifications);
    expect(n.map((x) => x.status)).toEqual(["killed", "killed"]);
    expect(messages.filter((m) => m.kind === "task_notification")).toHaveLength(1);
  });

  test("a message read mid-turn (queued_command) is a user message; other queued commands are not", () => {
    const norm = new DefaultTranscriptNormalizer();
    const line = (attachment: object) =>
      norm.normalizeLine(
        {
          type: "attachment",
          uuid: "q1",
          timestamp: "2026-12-22T15:10:51.755Z",
          attachment: { type: "queued_command", ...attachment },
        },
        { sessionId: "s" },
      ).messages;
    expect(line({ commandMode: "prompt", prompt: "second", origin: { kind: "human" } })).toMatchObject([
      { kind: "user", uuid: "q1", text: "second" },
    ]);
    expect(line({ commandMode: "prompt", prompt: "hi", origin: { kind: "peer" } })).toEqual([]);
    expect(line({ commandMode: "prompt", prompt: 5 })).toEqual([]);
  });

  test("a pasted prompt is shown without Claude Code's tags, typed or read mid-turn", () => {
    const norm = new DefaultTranscriptNormalizer();
    const text = (line: object) => {
      const [m] = norm.normalizeLine(
        { uuid: "p1", timestamp: "2026-12-22T15:10:51.755Z", ...line },
        { sessionId: "s" },
      ).messages;
      return m?.kind === "user" ? m.text : undefined;
    };
    const user = (content: string) => text({ type: "user", origin: { kind: "human" }, message: { content } });
    const paste = '\n\n<pasted_content id="19c3">\none\ntwo\n\n/tmp/Photo.jpg\n</pasted_content id="19c3">\n';
    expect(user(paste)).toBe("one\ntwo\n\n/tmp/Photo.jpg");
    expect(user(`look at this:${paste}and this:${paste.replaceAll("19c3", "ab01")}`)).toBe(
      "look at this:\n\none\ntwo\n\n/tmp/Photo.jpg\nand this:\n\none\ntwo\n\n/tmp/Photo.jpg",
    );
    expect(
      text({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: paste } }),
    ).toBe("one\ntwo\n\n/tmp/Photo.jpg");
    // Someone writing about the tags, not a paste.
    const about = 'what is <pasted_content id="1"> for?';
    expect(user(about)).toBe(about);
  });

  test("requires <task-id>; human prompts never parse", () => {
    expect(parseTaskNotifications("<task-notification><status>completed</status></task-notification>")).toEqual([]);
    const norm = new DefaultTranscriptNormalizer();
    const r = norm.normalizeLine(
      {
        type: "user",
        uuid: "u",
        timestamp: "2026-01-01T00:00:00Z",
        origin: { kind: "human" },
        message: { content: "<task-notification><task-id>x</task-id><status>completed</status></task-notification>" },
      },
      { sessionId: "s" },
    );
    expect(r.notifications).toEqual([]);
    expect(r.messages[0]?.kind).toBe("user");
  });

  test("subagent files: [SYSTEM NOTIFICATION] prefix", () => {
    const norm = new DefaultTranscriptNormalizer();
    const r = norm.normalizeLine(
      {
        type: "user",
        uuid: "u",
        timestamp: "2026-01-01T00:00:00Z",
        message: {
          content:
            "[SYSTEM NOTIFICATION - NOT USER INPUT] <task-notification><task-id>b1</task-id><status>failed</status></task-notification>",
        },
      },
      { sessionId: "s", agentId: "a1" },
    );
    expect(r.notifications.map((n) => n.status)).toEqual(["failed"]);
    expect(r.messages[0]).toMatchObject({ kind: "task_notification", agentId: "a1", taskId: "b1" });
  });
});

describe("subagent file", () => {
  test("agentId is set on messages (except tool_result, which has launchedAgentId)", () => {
    const { messages } = normalizeFile(
      fixturePath(SUBSLUG, SUB, "subagents", "agent-af89cd99071b6f6ab.jsonl"),
      SUB,
      "af89cd99071b6f6ab",
    );
    expect(messages.length).toBeGreaterThan(0);
    for (const m of messages) {
      if (m.kind === "tool_result") expect("agentId" in m).toBe(false);
      else expect(m.agentId).toBe("af89cd99071b6f6ab");
    }
  });
});

describe("defensive (D24)", () => {
  const norm = new DefaultTranscriptNormalizer();
  test.each<[string, unknown]>([
    ["null", null],
    ["number", 42],
    ["array", [1, 2]],
    ["string", "x"],
    ["user without message", { type: "user", uuid: "u" }],
    ["assistant content not array", { type: "assistant", uuid: "u", message: { content: 7 } }],
    [
      "blocks of garbage",
      { type: "assistant", uuid: "u", message: { content: [null, 1, { type: 5 }, { type: "tool_use" }] } },
    ],
    ["tool_result without id", { type: "user", uuid: "u", message: { content: [{ type: "tool_result" }] } }],
    ["derived-from garbage", { type: "derived-from", sessions: [null, { id: 1 }, "x"] }],
    [
      "attachment garbage",
      { type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: 5 } },
    ],
    ["system without subtype", { type: "system", uuid: "u" }],
  ])("%s", (_name, line) => {
    expect(() => norm.normalizeLine(line, { sessionId: "s" })).not.toThrow();
  });

  test("long text is truncated and flagged", () => {
    const r = new DefaultTranscriptNormalizer({ maxTextChars: 10 }).normalizeLine(
      { type: "user", uuid: "u", timestamp: 1, message: { content: "x".repeat(50) } },
      { sessionId: "s" },
    );
    expect(r.messages[0]).toMatchObject({ kind: "user", text: "x".repeat(10), truncated: true });
  });

  test("tool_use input strings are capped", () => {
    const r = norm.normalizeLine(
      {
        type: "assistant",
        uuid: "u",
        message: {
          content: [{ type: "tool_use", id: "t", name: "Write", input: { content: "y".repeat(10_000), n: 1 } }],
        },
      },
      { sessionId: "s" },
    );
    const m = r.messages[0] as TranscriptMessageOf<"tool_use"> & { input: { content: string; n: number } };
    expect(m.input.content.length).toBe(4096);
    expect(m.input.n).toBe(1);
    expect(m.truncated).toBe(true);
  });

  test("what a command printed comes without the terminal's colours", () => {
    const content =
      "<local-command-stdout>\x1b[1mContext usage\x1b[22m\n\x1b[38;2;136;136;136m⛁ \x1b[39mfree</local-command-stdout>";
    const r = norm.normalizeLine({ type: "system", subtype: "local_command", uuid: "c", content }, { sessionId: "s" });
    expect(r.messages[0]).toMatchObject({ kind: "local_command", output: "Context usage\n⛁ free" });
  });

  test("compact summary is reported for folding, not as a user message", () => {
    const r = norm.normalizeLine(
      { type: "user", uuid: "s1", parentUuid: "cb", isCompactSummary: true, message: { content: "Summary" } },
      { sessionId: "s" },
    );
    expect(r.messages).toEqual([]);
    expect(r.compactSummary).toEqual({ boundaryUuid: "cb", text: "Summary", truncated: false });
  });
});

test("poc hook fixtures exist (contract input)", () => {
  expect(readFileSync(join(POC_FIXTURES, "subagents", "hooks-print-mode.jsonl"), "utf8").length).toBeGreaterThan(0);
});
