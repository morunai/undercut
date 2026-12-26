/** Codex's items as transcript lines: read back with the real normalizer, as the chat has them. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tempDir } from "../testing";
import { DefaultTranscriptNormalizer } from "../transcripts/normalize";
import { CodexHistory, dropHistory } from "./history";
import { codexDraft, codexPlanBox } from "./screen";
import { bareCommand, type CodexItem, callsOf, endLines, type Line, linesOf, replyOf } from "./translate";

const item = (type: string, more: object = {}): CodexItem => ({
  type,
  id: "i1",
  startedAtMs: 1000,
  completedAtMs: 2000,
  ...more,
});
const unknown: string[] = [];
const normalizer = new DefaultTranscriptNormalizer({ log: (m) => unknown.push(m) });
/** The messages the apps get for these lines, without what every message has. */
const shown = (lines: Line[]) =>
  lines.flatMap(({ at, ...line }) =>
    normalizer
      .normalizeLine({ ...line, timestamp: new Date(at).toISOString() }, { sessionId: "s" })
      .messages.map(({ uuid: _u, sessionId: _s, ts: _t, ...m }) => m as Record<string, unknown>),
  );

describe("items", () => {
  test("a command without the shell around it, with its exit code when it failed", () => {
    const run = item("commandExecution", {
      command: "/bin/zsh -lc 'npm test'",
      status: "failed",
      exitCode: 2,
      aggregatedOutput: "1 failed\n",
    });
    expect(shown(linesOf(run))).toEqual([
      { kind: "tool_use", toolUseId: "i1", name: "Bash", input: { command: "npm test" }, messageId: "i1" },
      { kind: "tool_result", toolUseId: "i1", content: "Exit code 2\n1 failed\n", isError: true },
    ]);
    // While it runs: the same line, so that it is not written twice.
    expect(linesOf({ ...run, completedAtMs: null }, false)).toEqual(linesOf(run).slice(0, 1));
  });

  test("the script of a shell is unquoted as the shell would; anything else stays as it is", () => {
    expect(bareCommand(`/bin/zsh -lc ls`)).toBe("ls");
    expect(bareCommand(`/bin/bash -c 'it'"'"'s'`)).toBe("it's");
    expect(bareCommand(`/bin/zsh -lc "echo \\"\\$HOME\\" 'x'\nline"`)).toBe(`echo "$HOME" 'x'\nline`);
    for (const plain of ["ls -la", "/bin/zsh -lc 'a' b", "/bin/zsh -lc 'open", "/bin/zsh script.sh"]) {
      expect(bareCommand(plain)).toBe(plain);
    }
  });

  test("a patch: one call per file, each with both sides", () => {
    const diff = "@@ -1,3 +1,3 @@\n same\n-old\n+new\n--- not a header\n\\ No newline at end of file\n";
    const patch = item("fileChange", {
      status: "completed",
      changes: [
        { path: "/r/new.txt", kind: { type: "add" }, diff: "hi\n" },
        { path: "/r/a.ts", kind: { type: "update", move_path: "/r/b.ts" }, diff: `${diff}\n\nMoved to: /r/b.ts` },
        { path: "/r/gone.ts", kind: { type: "delete" }, diff: "bye\n" },
      ],
    });
    expect(callsOf(patch)).toEqual([
      { id: "i1", name: "Write", input: { file_path: "/r/new.txt", content: "hi\n" } },
      {
        id: "i1-1",
        name: "Edit",
        input: { file_path: "/r/a.ts", old_string: "same\nold\n-- not a header", new_string: "same\nnew" },
      },
      { id: "i1-2", name: "Edit", input: { file_path: "/r/gone.ts", old_string: "bye\n", new_string: "" } },
    ]);
    const results = shown(linesOf(patch)).filter((m) => m.kind === "tool_result");
    expect(results.map((r) => [r.toolUseId, r.content])).toEqual([
      ["i1", ""],
      ["i1-1", "Moved to /r/b.ts"],
      ["i1-2", ""],
    ]);
    expect(shown(linesOf({ ...patch, status: "declined" })).at(-1)).toMatchObject({
      content: "Declined.",
      isError: true,
    });
  });

  test("bug 5: questions beside a reply are part of it", () => {
    const ask = item("agentMessage", {
      text: "Almost done.",
      delivery: "async",
      questions: [
        { title: "Which color?", options: ["Red", "Blue"] },
        { title: "Why?", options: null },
      ],
    });
    expect(replyOf(ask)).toBe("Almost done.\n\n**Which color?**\n- Red\n- Blue\n\n**Why?**");
    expect(shown(linesOf(ask))).toEqual([{ kind: "assistant_text", text: replyOf(ask), messageId: "i1" }]);
  });

  test("tools of servers, a search, a picture, thoughts, a plan, a compaction", () => {
    const call = item("mcpToolCall", {
      server: "ccx",
      tool: "set_icon",
      arguments: { icon: "bug" },
      status: "completed",
    });
    expect(
      shown(linesOf({ ...call, result: { content: [{ type: "text", text: "ok" }, { type: "image" }] } })),
    ).toMatchObject([
      { name: "mcp__ccx__set_icon", input: { icon: "bug" } },
      { content: "ok\n[image]", isError: false },
    ]);
    expect(shown(linesOf({ ...call, error: { message: "no" } })).at(-1)).toMatchObject({
      content: "no",
      isError: true,
    });
    expect(linesOf(item("webSearch", { query: "" }), false)).toEqual([]);
    expect(shown(linesOf(item("webSearch", { query: "bun" })))[0]).toMatchObject({
      name: "WebSearch",
      input: { query: "bun" },
    });
    expect(shown(linesOf(item("imageView", { path: "/r/a.png" })))[0]).toMatchObject({ name: "Read" });
    expect(shown(linesOf(item("reasoning", { summary: ["one", "two"] })))).toMatchObject([
      { kind: "thinking", text: "one\n\ntwo" },
    ]);
    expect(linesOf(item("reasoning", { summary: [], content: [] }))).toEqual([]);
    expect(shown(linesOf(item("plan", { text: "# Plan" })))).toMatchObject([
      { name: "ExitPlanMode", input: { plan: "# Plan" } },
    ]);
    expect(shown(linesOf(item("contextCompaction")))).toEqual([{ kind: "compact_boundary" }]);
  });

  test("what the user said, with the names of pictures; text that looks like Claude Code's own stays text", () => {
    const content = [
      { type: "text", text: "<task-notification> look" },
      { type: "localImage", path: "/tmp/shot.png" },
      { type: "skill", name: "x", path: "/x" },
    ];
    expect(shown(linesOf(item("userMessage", { content })))).toEqual([
      { kind: "user", text: "<task-notification> look\n[Image: shot.png]" },
    ]);
  });

  test("bug 30: an item of a newer Codex, or one without its fields, is a line and never an error", () => {
    expect(shown(linesOf(item("quantumLeap", { flux: 1 })))).toEqual([
      { kind: "system", subtype: "informational", text: "Codex: quantum leap" },
    ]);
    const types = ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "imageView"];
    types.push("userMessage", "agentMessage", "exitedReviewMode", "plan", "reasoning", "collabAgentToolCall", "sleep");
    for (const type of types) {
      linesOf({ type, id: "x" });
      linesOf({ type, id: "x", changes: null, content: 3, arguments: "a", questions: {}, result: [], prompt: 1 });
    }
    expect(unknown).toEqual([]);
  });

  test("a turn that was stopped, or failed with whatever kind of error", () => {
    const turn = { id: "t", completedAt: 3 };
    expect(endLines({ ...turn, status: "completed" })).toEqual([]);
    expect(shown(endLines({ ...turn, status: "interrupted" }))).toEqual([
      { kind: "user", text: "[Request interrupted by user]" },
    ]);
    for (const [error, text] of [
      [{ message: "Limit.", codexErrorInfo: "usageLimitExceeded" }, "Limit."],
      [{ message: "Gone.", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }, "Gone."],
      [null, "Codex could not finish this turn."],
    ] as const) {
      expect(shown(endLines({ ...turn, status: "failed", error }))).toEqual([
        { kind: "system", subtype: "api_error", text },
      ]);
    }
  });
});

describe("the file", () => {
  const say = (id: string, text = id): Line[] => linesOf({ type: "agentMessage", id, text, completedAtMs: 1000 });
  const ids = (path: string) =>
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .map((l) => [l.uuid, l.parentUuid]);

  test("each line once, one after the other, also after a restart and a line that was cut off", () => {
    const home = tempDir("history-");
    const a = new CodexHistory(home, "s1", "/r");
    expect(existsSync(a.path)).toBe(false);
    a.title("no message yet");
    expect(existsSync(a.path)).toBe(false);
    expect(a.add([...say("1"), ...say("2")])).toBe(true);
    expect(a.add([...say("1"), ...say("2")])).toBe(false);
    a.title("A name");
    expect(statSync(a.path).mode & 0o777).toBe(0o600);
    writeFileSync(a.path, `${readFileSync(a.path, "utf8")}{"uuid":"3","parentU`);
    const b = new CodexHistory(home, "s1", "/r");
    b.title("A name");
    b.add([...say("2"), ...say("3")]);
    expect(ids(a.path)).toEqual([
      ["1", null],
      ["2", "1"],
      [undefined, undefined], // the name
      ["3", "2"],
    ]);
  });

  test("taken back in part, or as a whole; and gone with its thread", () => {
    const home = tempDir("history-");
    const a = new CodexHistory(home, "s1", "/r");
    a.add([...say("1"), ...say("2")]);
    a.replace(say("1"));
    a.add(say("2"));
    expect(ids(a.path)).toEqual([
      ["1", null],
      ["2", "1"],
    ]);
    a.replace([]);
    expect(existsSync(a.path)).toBe(false);
    a.add(say("4"));
    expect(ids(a.path)).toEqual([["4", null]]);
    dropHistory(home, "../history");
    expect(existsSync(a.path)).toBe(true);
    dropHistory(home, "s1");
    expect(existsSync(a.path)).toBe(false);
    expect(() => new CodexHistory(home, "../../x", "/r")).toThrow();
  });
});

test("the question under a finished plan, and what only looks like one", () => {
  const box = [
    "• Proposed Plan",
    "",
    "  Implement this plan?",
    "",
    "› 1. Yes, implement this plan          Switch to Default and start coding",
    "  2. Yes, clear context and implement  Fresh thread with this plan",
    "  3. No, stay in Plan mode             Continue planning with the model",
    "",
    "  enter select · esc back",
  ];
  expect(codexPlanBox(box.join("\n"))).toBe(true);
  const other = box.map((l) => l.replace("› 1", "  1").replace("  3. No", "› 3. No"));
  expect(codexPlanBox(`\x1b[1m${other.join("\n")}`)).toBe(true);
  // Somebody wrote the same, and the input box is there.
  const rule = "─".repeat(80);
  expect(codexPlanBox([...box, rule, "› Ask Codex to do anything", rule].join("\n"))).toBe(false);
  expect(codexPlanBox("• Implement this plan? I would.")).toBe(false);
  expect(codexPlanBox("")).toBe(false);
});

test("a draft in Codex's input box, and what only looks like one", () => {
  const box = (line: string) => `\x1b[2m  Worked for 1s\n\x1b[38;2;128;128;128m────\n${line}\n────\n  ? for shortcuts`;
  expect(codexDraft(box("\x1b[1m\x1b[39m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m"))).toBe(false);
  expect(codexDraft(box("\x1b[1m\x1b[39m›\x1b[0m a draft"))).toBe(true);
  expect(codexDraft(box("\x1b[1m\x1b[38;5;9m!\x1b[0m echo hi"))).toBe(true);
  expect(codexDraft(box("\x1b[1m\x1b[39m›\x1b[0m "))).toBe(false);
  expect(codexDraft("no box")).toBe(false);
});
