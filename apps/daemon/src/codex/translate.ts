/**
 * What Codex says, in the words the daemon already knows: items as the lines of a Claude transcript (codex/history.ts
 * writes them, transcripts/ reads them) and as tool calls for the hooks. Pure.
 *
 * The tools have the names the apps know how to show: a command is `Bash`, a patch one `Edit` or `Write` per file.
 */

/** A thread item. Only what every item has is certain; the rest is read with care. */
export interface CodexItem {
  type: string;
  id: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  [field: string]: unknown;
}

export interface CodexTurn {
  id: string;
  status: "inProgress" | "completed" | "interrupted" | "failed" | (string & {});
  items?: CodexItem[];
  error?: { message?: string; codexErrorInfo?: unknown } | null;
  /** Seconds. */
  startedAt?: number | null;
  completedAt?: number | null;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** A transcript line without its place in the file (history.ts adds that). */
export interface Line {
  uuid: string;
  at: number;
  type: "user" | "assistant" | "system";
  [field: string]: unknown;
}

const OUTPUT_MAX = 60_000;
/** What Claude Code writes when a turn is stopped: the apps show it as "Stopped". */
const INTERRUPTED = "[Request interrupted by user]";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : []);

/** The script of `/bin/zsh -lc '…'`, as which Codex runs every command; anything else as it is. */
export function bareCommand(command: string): string {
  const shell = /^\S*\/(?:ba|z)?sh -l?c /.exec(command);
  if (!shell) return command;
  let script = "";
  let rest = command.slice(shell[0].length);
  while (rest !== "") {
    const part = /^'([^']*)'|^"((?:[^"\\]|\\[\s\S])*)"|^\\([\s\S])|^([^\s'"\\]+)/.exec(rest);
    if (!part) return command; // more than one word
    script += part[1] ?? part[2]?.replace(/\\([$`"\\\n])/g, "$1") ?? part[3] ?? part[4] ?? "";
    rest = rest.slice(part[0].length);
  }
  return script;
}

/** Both sides of a unified diff, all its hunks together. */
function sides(diff: string): { old_string: string; new_string: string } {
  const before: string[] = [];
  const after: string[] = [];
  let inHunk = false;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    if (!inHunk || line.startsWith("@@") || line.startsWith("\\")) continue;
    if (line[0] !== "+") before.push(line.slice(1));
    if (line[0] !== "-") after.push(line.slice(1));
  }
  return { old_string: before.join("\n"), new_string: after.join("\n") };
}

export interface Change {
  path: string;
  kind: { type: string; move_path?: string | null };
  diff: string;
}

export const changesOf = (item: CodexItem): Change[] => list<Change>(item.changes);

/** Codex adds this below the diff of a file it moves. */
const moved = (c: Change): string => (c.kind.move_path ? c.diff.replace(/\n*Moved to: [^\n]*$/, "") : c.diff);

/** The tools an item runs; none for what is no tool. */
export function callsOf(item: CodexItem): ToolCall[] {
  const { id } = item;
  switch (item.type) {
    case "commandExecution":
      return [{ id, name: "Bash", input: { command: bareCommand(str(item.command)) } }];
    case "fileChange":
      return changesOf(item).map((c, i) => ({
        id: i === 0 ? id : `${id}-${i}`,
        ...(c.kind.type === "add"
          ? { name: "Write", input: { file_path: c.path, content: c.diff } }
          : {
              name: "Edit",
              input: {
                file_path: c.path,
                ...(c.kind.type === "delete" ? { old_string: c.diff, new_string: "" } : sides(moved(c))),
              },
            }),
      }));
    case "mcpToolCall":
      return [{ id, name: `mcp__${str(item.server)}__${str(item.tool)}`, input: record(item.arguments) }];
    case "dynamicToolCall":
      return [{ id, name: str(item.tool) || "tool", input: record(item.arguments) }];
    case "webSearch":
      return [{ id, name: "WebSearch", input: { query: str(item.query) } }];
    case "imageView":
      return [{ id, name: "Read", input: { file_path: str(item.path) } }];
    default:
      return [];
  }
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** What came back from the tool of a finished item. */
function resultOf(item: CodexItem, index: number): { content: string; isError: boolean } {
  const isError = item.status === "failed" || item.status === "declined" || item.success === false;
  if (item.status === "declined") return { content: "Declined.", isError };
  switch (item.type) {
    case "commandExecution": {
      const code = item.exitCode;
      const head = typeof code === "number" && code !== 0 ? `Exit code ${code}\n` : "";
      return { content: head + str(item.aggregatedOutput), isError };
    }
    case "fileChange": {
      const to = changesOf(item)[index]?.kind.move_path;
      return { content: isError ? "The change could not be made." : to ? `Moved to ${to}` : "", isError };
    }
    case "mcpToolCall": {
      const error = record(item.error).message;
      return { content: str(error) || texts(record(item.result).content), isError: isError || !!error };
    }
    case "dynamicToolCall":
      return { content: texts(item.contentItems), isError };
    default:
      return { content: "", isError };
  }
}

const texts = (blocks: unknown): string =>
  list<Record<string, unknown>>(blocks)
    .map((b) => str(b.text) || `[${str(b.type) || "content"}]`)
    .join("\n");

/** What the user said, a picture as its name. */
export function promptOf(item: CodexItem): string {
  return list<Record<string, unknown>>(item.content)
    .map((c) => {
      if (c.type === "text") return str(c.text);
      if (c.type === "image") return "[Image]";
      if (c.type === "localImage") return `[Image: ${str(c.path).split("/").at(-1)}]`;
      return ""; // a skill or a file is mentioned in the text too
    })
    .filter((text) => text !== "")
    .join("\n");
}

/**
 * What Codex said. Questions that do not hold up the turn come beside the text; the tab would look finished without
 * them.
 */
export function replyOf(item: CodexItem): string {
  const questions = list<{ title?: string; options?: string[] | null }>(item.questions).map((q) =>
    [`**${str(q.title)}**`, ...list<string>(q.options).map((o) => `- ${o}`)].join("\n"),
  );
  return [str(item.text), ...questions].filter((part) => part !== "").join("\n\n");
}

const AGENT_TOOLS: Record<string, string> = {
  spawnAgent: "Started an agent",
  resumeAgent: "Resumed an agent",
  sendInput: "Wrote to an agent",
  sendMessage: "Wrote to an agent",
  followupTask: "Gave an agent more work",
  wait: "Waited for its agents",
  closeAgent: "Closed an agent",
  interruptAgent: "Stopped an agent",
  listAgents: "Looked at its agents",
};

/** One line for what has no form of its own in the chat. */
function noteOf(item: CodexItem): string {
  switch (item.type) {
    case "collabAgentToolCall": {
      const prompt = str(item.prompt).trim().split("\n")[0]?.slice(0, 200);
      return (AGENT_TOOLS[str(item.tool)] ?? "Used an agent") + (prompt ? `: ${prompt}` : "");
    }
    case "subAgentActivity":
      return `Agent ${str(item.agentPath)} ${str(item.kind)}`;
    case "enteredReviewMode":
      return "Review started";
    case "imageGeneration":
      return `Made an image${item.savedPath ? `: ${str(item.savedPath)}` : ""}`;
    case "sleep":
      return `Waited ${Math.round(Number(item.durationMs ?? 0) / 1000)} s`;
    case "hookPrompt":
      return "A hook added instructions";
    default:
      // A newer Codex than this daemon knows.
      return `Codex: ${item.type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}`;
  }
}

/** `done` false: what is known when the item starts, so that a command shows while it runs. */
export function linesOf(item: CodexItem, done = true): Line[] {
  const { id } = item;
  const started = item.startedAtMs ?? item.completedAtMs ?? Date.now();
  const at = item.completedAtMs ?? started;
  const assistant = (uuid: string, when: number, ...content: object[]): Line => ({
    uuid,
    at: when,
    type: "assistant",
    message: { id: uuid, role: "assistant", content },
  });

  const calls = callsOf(item);
  if (calls.length > 0) {
    // What is searched for is only known at the end.
    if (!done && item.type === "webSearch") return [];
    return calls.flatMap((c, i) => {
      const use = assistant(c.id, started, { type: "tool_use", id: c.id, name: c.name, input: c.input });
      if (!done) return [use];
      const { content, isError } = resultOf(item, i);
      const result = {
        type: "tool_result",
        tool_use_id: c.id,
        is_error: isError,
        content: content.slice(0, OUTPUT_MAX),
      };
      return [use, { uuid: `${c.id}-r`, at, type: "user", message: { role: "user", content: [result] } }];
    });
  }
  if (!done) return [];
  switch (item.type) {
    case "userMessage":
      return [
        { uuid: id, at, type: "user", origin: { kind: "human" }, message: { role: "user", content: promptOf(item) } },
      ];
    case "agentMessage":
      return [assistant(id, at, { type: "text", text: replyOf(item) })];
    case "exitedReviewMode":
      return [assistant(id, at, { type: "text", text: str(item.review) })];
    case "plan":
      return [assistant(id, at, { type: "tool_use", id, name: "ExitPlanMode", input: { plan: str(item.text) } })];
    case "reasoning": {
      const thinking = (list(item.summary).length > 0 ? list(item.summary) : list(item.content)).join("\n\n");
      return thinking === "" ? [] : [assistant(id, at, { type: "thinking", thinking })];
    }
    case "contextCompaction":
      return [{ uuid: id, at, type: "system", subtype: "compact_boundary" }];
    default:
      return [{ uuid: id, at, type: "system", subtype: "informational", content: noteOf(item) }];
  }
}

/** A question and what came of it. Codex does not list it among the turn's items. */
export function questionLines(id: string, input: Record<string, unknown>, answer: string, at: number): Line[] {
  const use = { type: "tool_use", id, name: "AskUserQuestion", input };
  const result = { type: "tool_result", tool_use_id: id, is_error: false, content: answer };
  return [
    { uuid: id, at, type: "assistant", message: { id, role: "assistant", content: [use] } },
    { uuid: `${id}-r`, at, type: "user", message: { role: "user", content: [result] } },
  ];
}

/** How a turn ended, when it did not simply finish. */
export function endLines(turn: CodexTurn): Line[] {
  const uuid = `${turn.id}-end`;
  const at = turn.completedAt ? turn.completedAt * 1000 : Date.now();
  if (turn.status === "interrupted") {
    return [{ uuid, at, type: "user", origin: { kind: "human" }, message: { role: "user", content: INTERRUPTED } }];
  }
  if (turn.status === "failed")
    return [{ uuid, at, type: "system", subtype: "api_error", content: failureOf(turn).text }];
  return [];
}

/** Why a turn failed: Codex's name for it and its sentence. */
export function failureOf(turn: CodexTurn): { error: string; text: string } {
  const info = turn.error?.codexErrorInfo;
  const error = typeof info === "string" ? info : (Object.keys(record(info))[0] ?? "failed");
  return { error, text: turn.error?.message || "Codex could not finish this turn." };
}
