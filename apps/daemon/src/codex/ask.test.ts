import { describe, expect, test } from "bun:test";
import { cardOf } from "./ask";
import type { CodexItem } from "./translate";

const ask = (method: string, params: Record<string, unknown>, item?: CodexItem) =>
  cardOf({ method, id: 1, params }, item, "/w");
const allow = { behavior: "allow" as const };
const deny = { behavior: "deny" as const };

describe("a card shows all that is allowed, or there is none", () => {
  test("a command: without its shell, with why and, when it is another one, where", () => {
    const method = "item/commandExecution/requestApproval";
    const command = "/bin/zsh -lc 'rm -rf build'";
    const card = ask(method, { kind: "command", command, cwd: "/w", reason: "Clean up?" });
    expect(card).toMatchObject({
      toolName: "Bash",
      toolInput: { command: "rm -rf build", description: "Clean up?" },
    });
    expect(card?.answer(allow)).toEqual({ decision: "accept" });
    expect(card?.answer(deny)).toEqual({ decision: "decline" });
    expect(ask(method, { command, cwd: "/elsewhere" })?.toolInput).toEqual({
      command: "rm -rf build",
      cwd: "/elsewhere",
    });
    const net = { networkApprovalContext: { host: "example.com" } };
    expect(ask(method, { command: "curl x", ...net })?.toolInput.description).toBe("Network access: example.com");
    // What a yes would do besides is not to be seen on a card, or a plain yes is not among the answers.
    for (const more of [
      { kind: "writeStdin" },
      { additionalPermissions: { network: true } },
      { availableDecisions: ["cancel"] },
      { command: null },
    ]) {
      expect(ask(method, { command, ...more })).toBeUndefined();
    }
  });

  test("a patch: a diff of one file; several, a moved or a deleted one by name; none without its change", () => {
    const method = "item/fileChange/requestApproval";
    const patch = (...changes: object[]): CodexItem => ({ type: "fileChange", id: "p", changes });
    const edit = { path: "/w/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" };
    const gone = { path: "/w/b.ts", kind: { type: "delete" }, diff: "old\n" };
    const moved = { ...edit, kind: { type: "update", move_path: "/w/c.ts" } };
    expect(ask(method, { reason: "why" }, patch(edit))).toMatchObject({
      toolName: "Edit",
      toolInput: { file_path: "/w/a.ts", old_string: "a", new_string: "b", description: "why" },
    });
    expect(ask(method, {}, patch(edit, gone))).toMatchObject({
      toolName: "Patch",
      toolInput: { "update /w/a.ts": edit.diff, "delete /w/b.ts": "old\n" },
    });
    expect(Object.keys(ask(method, {}, patch(moved))?.toolInput ?? {})).toEqual(["update /w/a.ts -> /w/c.ts"]);
    expect(ask(method, {}, patch(gone))?.toolName).toBe("Patch");
    expect(ask(method, {})).toBeUndefined();
    expect(ask(method, { grantRoot: "/" }, patch(edit))).toBeUndefined();
  });

  test("a tool of an MCP server; its other questions, wider rights and the unknown are the terminal's", () => {
    const method = "mcpServer/elicitation/request";
    const _meta = { codex_approval_kind: "mcp_tool_call", tool_name: "say", tool_params: { text: "hi" } };
    const card = ask(method, { serverName: "echo", _meta });
    expect(card).toMatchObject({ toolName: "mcp__echo__say", toolInput: { text: "hi" } });
    expect(card?.answer(allow)).toEqual({ action: "accept", content: null, _meta: null });
    expect(card?.answer(deny)).toMatchObject({ action: "decline" });
    expect(ask(method, { serverName: "echo", _meta: null, message: "Your name?" })).toBeUndefined();
    expect(ask("item/permissions/requestApproval", {})).toBeUndefined();
    expect(ask("item/tool/call", {})).toBeUndefined();
  });

  test("questions: answers go back under their ids; a secret or two alike are the terminal's", () => {
    const method = "item/tool/requestUserInput";
    const color = {
      id: "c",
      header: "Color",
      question: "Which color?",
      options: [{ label: "Red", description: "warm" }],
    };
    const name = { id: "n", header: "", question: "Name?", options: null };
    const card = ask(method, { questions: [color, name] });
    expect(card?.toolInput).toEqual({
      questions: [
        { question: "Which color?", header: "Color", options: color.options, multiSelect: false },
        { question: "Name?", header: "", options: [], multiSelect: false },
      ],
    });
    const answers = { "Which color?": "Red", "Name?": "Ánh" };
    expect(card?.answer({ ...allow, updatedInput: { answers } })).toEqual({
      answers: { c: { answers: ["Red"] }, n: { answers: ["Ánh"] } },
    });
    expect(card?.answer(deny)).toEqual({ answers: {} });
    expect(ask(method, { questions: [color, { ...name, isSecret: true }] })).toBeUndefined();
    expect(ask(method, { questions: [color, { ...color, id: "d" }] })).toBeUndefined();
    expect(ask(method, {})).toBeUndefined();
  });
});
