/**
 * What Codex asks the user, as the card apps have for it, and the user's answer in Codex's words. Pure.
 *
 * Only what a card can show in full gets one: whoever says yes must see everything that is allowed. The rest (a wider
 * permission, a secret, a form of an MCP server, what this version does not know) stays with the terminal.
 */
import type { PermissionHookDecision } from "@ccx/protocol";
import type { ServerMessage } from "./rpc";
import { bareCommand, type CodexItem, callsOf, changesOf } from "./translate";

export interface Card {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The result of Codex's request. */
  answer(decision: PermissionHookDecision): object;
}

interface Question {
  id: string;
  header?: string;
  question: string;
  isSecret?: boolean;
  options?: { label: string; description?: string }[] | null;
}

type Params = Record<string, unknown>;
const decision = (d: PermissionHookDecision) => ({ decision: d.behavior === "allow" ? "accept" : "decline" });

/** `item`: the patch a request to change files is about; it only names it. `cwd`: the thread's folder. */
export function cardOf({ method, params: p }: ServerMessage, item?: CodexItem, cwd?: string): Card | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return commandCard(p, cwd);
    case "item/fileChange/requestApproval":
      // `grantRoot`: every later change in a folder too.
      return item && !p.grantRoot ? patchCard(item, p.reason) : undefined;
    case "mcpServer/elicitation/request": {
      const meta = (p._meta ?? {}) as Params;
      if (meta.codex_approval_kind !== "mcp_tool_call" || typeof meta.tool_name !== "string") return undefined;
      return {
        toolName: `mcp__${p.serverName}__${meta.tool_name}`,
        toolInput: (meta.tool_params ?? {}) as Params,
        answer: (d) => ({ action: d.behavior === "allow" ? "accept" : "decline", content: null, _meta: null }),
      };
    }
    case "item/tool/requestUserInput":
      return questionCard((p.questions ?? []) as Question[]);
    default:
      return undefined;
  }
}

function commandCard(p: Params, cwd?: string): Card | undefined {
  const offered = p.availableDecisions as unknown[] | null | undefined;
  if (typeof p.command !== "string" || p.command === "" || (offered && !offered.includes("accept"))) return undefined;
  // Input for a command that runs already, or more rights than its line says.
  if ((p.kind ?? "command") !== "command" || p.additionalPermissions) return undefined;
  const network = p.networkApprovalContext as { host?: string } | null | undefined;
  const why = [p.reason, network?.host && `Network access: ${network.host}`].filter(Boolean).join("\n");
  return {
    toolName: "Bash",
    toolInput: {
      command: bareCommand(p.command),
      ...(why ? { description: why } : {}),
      ...(typeof p.cwd === "string" && p.cwd !== cwd ? { cwd: p.cwd } : {}),
    },
    answer: decision,
  };
}

/** One file as the edit it is, which apps show as a diff; several, a moved or a deleted one all in one card. */
function patchCard(item: CodexItem, reason: unknown): Card | undefined {
  const changes = changesOf(item);
  const [call] = callsOf(item);
  if (!call) return undefined;
  const why = typeof reason === "string" && reason !== "" ? { description: reason } : {};
  const [only] = changes;
  if (changes.length === 1 && only && only.kind.type !== "delete" && !only.kind.move_path) {
    return { toolName: call.name, toolInput: { ...call.input, ...why }, answer: decision };
  }
  const files = changes.map((c) => {
    const to = c.kind.move_path ? ` -> ${c.kind.move_path}` : "";
    return [`${c.kind.type} ${c.path}${to}`, c.diff];
  });
  return { toolName: "Patch", toolInput: { ...why, ...Object.fromEntries(files) }, answer: decision };
}

function questionCard(questions: Question[]): Card | undefined {
  const texts = new Set(questions.map((q) => q.question));
  // Answers come back by the text of their question.
  if (texts.size === 0 || texts.size !== questions.length || texts.has("")) return undefined;
  if (questions.some((q) => q.isSecret)) return undefined;
  return {
    toolName: "AskUserQuestion",
    toolInput: {
      questions: questions.map((q) => ({
        question: q.question,
        header: q.header ?? "",
        options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description ?? "" })),
        multiSelect: false,
      })),
    },
    answer: (d) => {
      const given = (d.updatedInput?.answers ?? {}) as Record<string, string>;
      const answered = questions.filter((q) => Object.hasOwn(given, q.question));
      return { answers: Object.fromEntries(answered.map((q) => [q.id, { answers: [given[q.question]] }])) };
    },
  };
}

/** The same in one line, for when only the terminal can answer. */
export function questionOf({ method, params: p }: ServerMessage): { text: string; toolName?: string } {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return { text: `Bash: ${bareCommand(String(p.command ?? "")).split("\n")[0]}`.slice(0, 200), toolName: "Bash" };
    case "item/fileChange/requestApproval":
      return { text: "Codex asks to change files", toolName: "Edit" };
    case "item/tool/requestUserInput": {
      const first = (p.questions as Question[] | undefined)?.[0]?.question;
      return { text: (first ?? "Codex asks a question").slice(0, 200) };
    }
    case "mcpServer/elicitation/request":
      return { text: String(p.message ?? "A tool asks a question").slice(0, 200) };
    default:
      return { text: "Codex is waiting for an answer" };
  }
}
