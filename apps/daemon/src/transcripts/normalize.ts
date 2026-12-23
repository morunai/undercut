/**
 * jsonl line → TranscriptMessage[] (subagents report §5.1, ADR 0001 D22, D24).
 *
 * Pure and defensive: never throws, whatever the line holds. About 30 top-level `type`s exist and they
 * change between minor versions; unknown types (and unknown `system` subtypes / assistant block types)
 * are skipped and logged once per process. Messages carry the line `uuid`; an assistant API message is
 * split one block per line, so blocks of one line share a uuid (clients key by uuid + kind).
 */

import type { TranscriptMessageOf } from "@ccx/protocol";
import type { LineContext, NormalizedLine, TaskNotification, TranscriptNormalizer } from "../interfaces";
import { stripAnsi } from "../tmux/screen";
import { imageRefs } from "./media";

/** Per-message text cap (characters). Longer text is cut and the message gets `truncated: true`. */
export const MAX_TEXT_CHARS = 32_768;
/** Cap for each string value inside a tool_use `input`. */
export const MAX_INPUT_STRING_CHARS = 4_096;

/** Structured `toolUseResult` facts the agent rules need (D19) beyond what the message carries. */
export interface ToolResultFact {
  toolUseId: string;
  /** `toolUseResult.status`: `async_launched` | `completed` | `forked` | … */
  status?: string;
  agentId?: string;
  outputFile?: string;
  backgroundTaskId?: string;
  backgroundOutputPath?: string;
  isError: boolean;
}

/**
 * A background Bash call's result as the model reads it. A subagent's transcript has only this for Bash, no
 * `toolUseResult`; without the id the command would look finished. It is text any command could print, so a path
 * counts only in Claude Code's own shape (`…/tasks/<id>.output`).
 */
const BACKGROUND_SHELL_RE =
  /^Command running in background with ID: ([A-Za-z0-9_-]{1,64})\.(?: Output is being written to: (\/.+?\/tasks\/\1\.output)\.)?/;

/** NormalizedLine plus what the tailer and fork detector need. Still a valid NormalizedLine. */
export interface NormalizedLineEx extends NormalizedLine {
  toolResults: ToolResultFact[];
  /** `isCompactSummary` user line: folded into the compact_boundary it follows (its parentUuid). */
  compactSummary?: { boundaryUuid?: string; text: string; truncated: boolean };
  /** Top-level `type` when it is a string. */
  type?: string;
  /** Line `timestamp` in epoch ms, when present and valid. */
  ts?: number;
  cwd?: string;
  gitBranch?: string;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const int = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.round(n);
};

/** Known top-level types that carry nothing for the transcript view (bookkeeping). */
const IGNORED_TYPES = new Set([
  "api-request",
  "api-request-route",
  "api-request-blob",
  "api-request-shape",
  "atis-latch",
  "mode",
  "session-owner",
  "bridge-session",
  "pr-link",
  "file-history-snapshot",
  "file-history-delta",
  "data-flow-records",
  "data-flow-incomplete",
  "tools-used",
  "cost-state",
  "artifact-autoreact-ledger",
  "fork-context-ref",
  "summary",
  "progress",
]);

/** `system` subtypes shown as SystemMessage (text = `content`). */
const SHOWN_SYSTEM_SUBTYPES = new Set([
  "informational",
  "away_summary",
  "agents_killed",
  "model_refusal_fallback",
  "model_consent_fallback",
  "api_error",
  "turn_duration",
]);
/** `system` subtypes deliberately not shown. */
const HIDDEN_SYSTEM_SUBTYPES = new Set(["stop_hook_summary", "bridge_status"]);

/** At most `max` characters, without the colours of a terminal (output of `/context`, `!` commands and tools). */
function clip(raw: string, max = MAX_TEXT_CHARS): { text: string; truncated: boolean } {
  const text = raw.includes("\x1b") ? stripAnsi(raw) : raw;
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true };
}

function parseTs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/** Text of a string or `[{type:"text"},{type:"image"}…]` content. */
function contentText(content: unknown): { text: string; images: number; blocks: Obj[] } {
  if (typeof content === "string") return { text: content, images: 0, blocks: [] };
  if (!Array.isArray(content)) return { text: "", images: 0, blocks: [] };
  const parts: string[] = [];
  let images = 0;
  const blocks: Obj[] = [];
  for (const b of content) {
    if (!isObj(b)) continue;
    blocks.push(b);
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "image") images++;
  }
  return { text: parts.join("\n"), images, blocks };
}

const PASTED_RE = /<pasted_content id="([^"\n]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">/g;

/** What was typed or pasted, without the tags Claude Code puts around a paste of several lines or a long one. */
export function withoutPasteTags(text: string): string {
  if (!text.includes("<pasted_content id=")) return text;
  const bare = text.replace(PASTED_RE, (_, _id, pasted: string) => pasted);
  return bare === text ? text : bare.replace(/^\n+|\n+$/g, "");
}

/** tool_result `content`: string, or blocks (text kept, others summarised as `[type]`). */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (!isObj(b)) continue;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else parts.push(`[${typeof b.type === "string" ? b.type : "block"}]`);
  }
  return parts.join("\n");
}

/** Copy of a tool input with long strings cut (depth/size bounded). */
function clipInput(input: unknown, depth = 0): { value: unknown; truncated: boolean } {
  if (typeof input === "string") {
    const c = clip(input, MAX_INPUT_STRING_CHARS);
    return { value: c.text, truncated: c.truncated };
  }
  if (depth > 8 || input === null || typeof input !== "object") return { value: input, truncated: false };
  let truncated = false;
  if (Array.isArray(input)) {
    const out: unknown[] = [];
    for (const item of input.slice(0, 500)) {
      const c = clipInput(item, depth + 1);
      truncated ||= c.truncated;
      out.push(c.value);
    }
    return { value: out, truncated: truncated || input.length > 500 };
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(input)) {
    const c = clipInput(v, depth + 1);
    truncated ||= c.truncated;
    out[k] = c.value;
  }
  return { value: out, truncated };
}

// --- <task-notification> (D22) ---------------------------------------------------------------

const NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;

function tag(body: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
  return m ? (m[1] as string).trim() : undefined;
}

function tagInt(body: string, name: string): number | undefined {
  const v = tag(body, name);
  if (v === undefined || !/^\d+$/.test(v)) return undefined;
  return Number(v);
}

/**
 * Every `<task-notification>` block in `text` that has a `<task-id>` child (D22). Call only on the
 * allowed fields (user text, queued_command prompt, queue-operation enqueue content), never on a
 * whole line: tool descriptions in api-request-shape / prompt_snapshot contain the literal tag.
 */
export function parseTaskNotifications(text: string): TaskNotification[] {
  const out: TaskNotification[] = [];
  if (!text.includes("<task-notification>")) return out;
  for (const m of text.matchAll(NOTIFICATION_RE)) {
    const body = m[1] as string;
    const taskId = tag(body, "task-id");
    if (!taskId) continue;
    const n: TaskNotification = { taskId, status: tag(body, "status") ?? "unknown" };
    const toolUseId = tag(body, "tool-use-id");
    if (toolUseId) n.toolUseId = toolUseId;
    const summary = tag(body, "summary");
    if (summary !== undefined) n.summary = summary;
    const result = tag(body, "result");
    if (result !== undefined) n.result = result;
    const outputFile = tag(body, "output-file");
    if (outputFile) n.outputFile = outputFile;
    const usageBody = tag(body, "usage");
    if (usageBody !== undefined) {
      const usage: NonNullable<TaskNotification["usage"]> = {};
      const tokens = tagInt(usageBody, "subagent_tokens");
      if (tokens !== undefined) usage.subagentTokens = tokens;
      const toolUses = tagInt(usageBody, "tool_uses");
      if (toolUses !== undefined) usage.toolUses = toolUses;
      const durationMs = tagInt(usageBody, "duration_ms");
      if (durationMs !== undefined) usage.durationMs = durationMs;
      n.usage = usage;
    }
    out.push(n);
  }
  return out;
}

/** D22 dedupe key: (task-id, status, usage). */
export function notificationKey(n: TaskNotification): string {
  const u = n.usage;
  return `${n.taskId}|${n.status}|${u?.subagentTokens ?? ""}|${u?.toolUses ?? ""}|${u?.durationMs ?? ""}`;
}

/** `… completed (exit code 0)`, `… failed with exit code 3`: the end of a shell notification's summary. */
export function exitCodeFromSummary(summary: string | undefined): number | undefined {
  if (!summary) return undefined;
  const m = /[( ]exit code (-?\d+)\)?\s*$/.exec(summary);
  return m ? Number(m[1]) : undefined;
}

const NOTIFICATION_START_RE = /^\s*(?:\[SYSTEM NOTIFICATION[^\]]*\]\s*)?<task-notification>/;
const COMMAND_START_RE =
  /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr)>/;
const AGENT_MESSAGE_RE = /^\s*<agent-message(?:\s+from="([^"]*)")?[^>]*>([\s\S]*?)(?:<\/agent-message>\s*)?$/;

// --- normalizer --------------------------------------------------------------------------------

export interface NormalizerOptions {
  /** Called once per unknown type / subtype / block type (D24: log once, skip). */
  log?: (message: string) => void;
  maxTextChars?: number;
}

export class DefaultTranscriptNormalizer implements TranscriptNormalizer {
  private readonly seenUnknown = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly maxText: number;

  constructor(opts: NormalizerOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.maxText = opts.maxTextChars ?? MAX_TEXT_CHARS;
  }

  normalizeLine(line: unknown, ctx: LineContext): NormalizedLineEx {
    const out: NormalizedLineEx = { messages: [], meta: [], notifications: [], toolResults: [] };
    try {
      this.fill(line, ctx, out);
    } catch (err) {
      // Defensive: a shape we did not anticipate must never break the tailer.
      this.unknown(`malformed line (${err instanceof Error ? err.message : String(err)})`);
      out.messages = [];
    }
    return out;
  }

  private unknown(what: string): void {
    if (this.seenUnknown.has(what)) return;
    this.seenUnknown.add(what);
    this.log(`transcript: skipping unknown ${what}`);
  }

  private fill(line: unknown, ctx: LineContext, out: NormalizedLineEx): void {
    if (!isObj(line)) return;
    const type = str(line.type);
    if (type !== undefined) out.type = type;
    const uuid = str(line.uuid);
    const parentUuid = str(line.parentUuid);
    const logicalParentUuid = str(line.logicalParentUuid);
    if (uuid) {
      out.chain = { uuid };
      if (parentUuid) out.chain.parentUuid = parentUuid;
      if (logicalParentUuid) out.chain.logicalParentUuid = logicalParentUuid;
    }
    const ts = parseTs(line.timestamp);
    if (ts !== undefined) out.ts = ts;
    const cwd = str(line.cwd);
    if (cwd) out.cwd = cwd;
    const gitBranch = str(line.gitBranch);
    if (gitBranch) out.gitBranch = gitBranch;

    const base: BaseFn = () => {
      const b: MessageBase = {
        uuid: uuid as string,
        sessionId: ctx.sessionId,
        ts: ts ?? 0,
      };
      if (parentUuid) b.parentUuid = parentUuid;
      if (ctx.agentId) b.agentId = ctx.agentId;
      return b;
    };

    switch (type) {
      case "user":
        this.user(line, uuid ? base : undefined, out);
        return;
      case "assistant":
        if (uuid) this.assistant(line, base, out);
        return;
      case "system":
        if (uuid) this.system(line, base, out);
        return;
      case "attachment": {
        const a = line.attachment;
        if (isObj(a) && a.type === "queued_command" && a.commandMode === "task-notification") {
          out.notifications.push(...parseTaskNotifications(contentText(a.prompt).text));
        } else if (isObj(a) && a.type === "queued_command" && uuid) {
          this.queuedPrompt(a, base, out);
        }
        return;
      }
      case "queue-operation":
        if (line.operation === "enqueue")
          out.notifications.push(...parseTaskNotifications(contentText(line.content).text));
        return;
      case "ai-title":
      case "custom-title":
      case "agent-name": {
        const title = str(line.aiTitle) ?? str(line.customTitle) ?? str(line.agentName);
        if (title?.trim()) out.meta.push({ kind: "title", source: type, title: title.trim() });
        return;
      }
      case "permission-mode": {
        const mode = str(line.permissionMode) ?? str(line.mode);
        if (mode) out.meta.push({ kind: "permission_mode", mode });
        return;
      }
      case "derived-from": {
        const sessions: { id: string; via: string }[] = [];
        if (Array.isArray(line.sessions)) {
          for (const s of line.sessions) {
            if (isObj(s) && typeof s.id === "string" && typeof s.via === "string")
              sessions.push({ id: s.id, via: s.via });
          }
        }
        if (sessions.length > 0) out.meta.push({ kind: "derived_from", sessions });
        return;
      }
      case "last-prompt": {
        const leafUuid = str(line.leafUuid);
        if (leafUuid) out.meta.push({ kind: "last_prompt", leafUuid });
        return;
      }
      case "continued-in": {
        const target =
          str(line.continuedInSessionId) ??
          str(line.targetSessionId) ??
          str(line.newSessionId) ??
          str(line.toSessionId);
        if (target) out.meta.push({ kind: "continued_in", sessionId: target });
        return;
      }
      default:
        if (type === undefined) this.unknown("line without type");
        else if (!IGNORED_TYPES.has(type)) this.unknown(`type "${type}"`);
    }
  }

  private user(line: Obj, base: BaseFn | undefined, out: NormalizedLineEx): void {
    const message = isObj(line.message) ? line.message : {};
    const { text: rawText, images, blocks } = contentText(message.content);
    const refs = imageRefs(message.content);
    const toolResults = blocks.filter((b) => b.type === "tool_result");
    if (toolResults.length > 0) {
      const tur = isObj(line.toolUseResult) ? line.toolUseResult : undefined;
      for (const b of toolResults) {
        const toolUseId = str(b.tool_use_id);
        if (!toolUseId) continue;
        const isError = b.is_error === true;
        const fact: ToolResultFact = { toolUseId, isError };
        // toolUseResult describes the line's (single) tool_result.
        if (tur && toolResults.length === 1) {
          const status = str(tur.status);
          if (status) fact.status = status;
          const agentId = str(tur.agentId);
          if (agentId) fact.agentId = agentId;
          const outputFile = str(tur.outputFile);
          if (outputFile) fact.outputFile = outputFile;
          const bg = str(tur.backgroundTaskId);
          if (bg) fact.backgroundTaskId = bg;
          const bgPath = str(tur.backgroundOutputPath);
          if (bgPath) fact.backgroundOutputPath = bgPath;
        } else if (!isError) {
          const shell = BACKGROUND_SHELL_RE.exec(toolResultText(b.content));
          if (shell) {
            fact.backgroundTaskId = shell[1] as string;
            if (shell[2]) fact.backgroundOutputPath = shell[2];
          }
        }
        out.toolResults.push(fact);
        if (!base) continue;
        const { agentId: _omit, ...common } = base();
        const c = clip(toolResultText(b.content), this.maxText);
        const msg: TranscriptMessageOf<"tool_result"> = {
          kind: "tool_result",
          ...common,
          toolUseId,
          content: c.text,
          isError,
        };
        if (c.truncated) msg.truncated = true;
        if (fact.agentId) msg.launchedAgentId = fact.agentId;
        if (fact.backgroundTaskId) msg.backgroundTaskId = fact.backgroundTaskId;
        if (fact.status) msg.resultStatus = fact.status;
        const shots = refs.byBlock.get(b);
        if (shots && shots.length > 0) msg.images = shots;
        out.messages.push(msg);
      }
      return;
    }

    const origin = isObj(line.origin) ? str(line.origin.kind) : undefined;

    if (line.isCompactSummary === true) {
      const c = clip(rawText, this.maxText);
      out.compactSummary = { text: c.text, truncated: c.truncated };
      const p = str(line.parentUuid);
      if (p) out.compactSummary.boundaryUuid = p;
      return;
    }

    // D22: notifications only from user text that is a notification turn (never a human prompt).
    if (origin === "task-notification" || (origin !== "human" && NOTIFICATION_START_RE.test(rawText))) {
      const parsed = parseTaskNotifications(rawText);
      if (parsed.length > 0) {
        out.notifications.push(...parsed);
        if (base) {
          for (const n of parsed) {
            const msg: TranscriptMessageOf<"task_notification"> = {
              kind: "task_notification",
              ...base(),
              taskId: n.taskId,
              status: n.status,
            };
            if (n.toolUseId) msg.toolUseId = n.toolUseId;
            if (n.summary !== undefined) msg.summary = clip(n.summary, this.maxText).text;
            if (n.outputFile) msg.outputFile = n.outputFile;
            out.messages.push(msg);
          }
        }
        return;
      }
    }

    if (line.isMeta === true || !base) return;

    const agentMsg = origin === "peer" || /^\s*<agent-message/.test(rawText);
    if (agentMsg) {
      const m = AGENT_MESSAGE_RE.exec(rawText);
      const from = (isObj(line.origin) ? str(line.origin.from) : undefined) ?? (m?.[1] || undefined);
      const c = clip((m ? (m[2] as string) : rawText).trim(), this.maxText);
      const msg: TranscriptMessageOf<"agent_message"> = { kind: "agent_message", ...base(), text: c.text };
      if (from) msg.fromAgentId = from;
      if (c.truncated) msg.truncated = true;
      out.messages.push(msg);
      return;
    }

    if (COMMAND_START_RE.test(rawText)) {
      out.messages.push(this.localCommand(rawText, base()));
      return;
    }

    if (rawText === "" && images === 0) return;
    const c = clip(withoutPasteTags(rawText), this.maxText);
    const msg: TranscriptMessageOf<"user"> = { kind: "user", ...base(), text: c.text };
    if (c.truncated) msg.truncated = true;
    if (images > 0) msg.imageCount = images;
    if (refs.topLevel.length > 0) msg.images = refs.topLevel;
    out.messages.push(msg);
  }

  /** A message the user sent while Claude worked, read mid-turn: the transcript has no `user` line for it. */
  private queuedPrompt(a: Obj, base: BaseFn, out: NormalizedLineEx): void {
    if (a.commandMode !== "prompt" || a.isMeta === true) return;
    if (isObj(a.origin) && a.origin.kind !== "human") return;
    const { text, images } = contentText(a.prompt);
    if (text === "" && images === 0) return;
    const c = clip(withoutPasteTags(text), this.maxText);
    const msg: TranscriptMessageOf<"user"> = { kind: "user", ...base(), text: c.text };
    if (c.truncated) msg.truncated = true;
    if (images > 0) msg.imageCount = images;
    out.messages.push(msg);
  }

  private localCommand(text: string, b: MessageBase): TranscriptMessageOf<"local_command"> {
    const name = tag(text, "command-name") ?? tag(text, "bash-input");
    const args = tag(text, "command-args");
    const output = [
      tag(text, "local-command-stdout"),
      tag(text, "local-command-stderr"),
      tag(text, "bash-stdout"),
      tag(text, "bash-stderr"),
    ]
      .filter((s): s is string => s !== undefined && s !== "")
      .join("\n");
    const msg: TranscriptMessageOf<"local_command"> = { kind: "local_command", ...b };
    if (name !== undefined) msg.command = args ? `${name} ${args}` : name;
    if (output !== "") {
      const c = clip(output, this.maxText);
      msg.output = c.text;
      if (c.truncated) msg.truncated = true;
    }
    return msg;
  }

  private assistant(line: Obj, base: BaseFn, out: NormalizedLineEx): void {
    const message = isObj(line.message) ? line.message : {};
    const messageId = str(message.id);
    const model = str(message.model);
    if (line.isApiErrorMessage === true) {
      const c = clip(contentText(message.content).text, this.maxText);
      out.messages.push({ kind: "system", ...base(), subtype: "api_error", text: c.text });
      return;
    }
    const content = message.content;
    const blocks: unknown[] =
      typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (!isObj(b)) continue;
      switch (b.type) {
        case "text": {
          const c = clip(str(b.text) ?? "", this.maxText);
          const msg: TranscriptMessageOf<"assistant_text"> = { kind: "assistant_text", ...base(), text: c.text };
          if (c.truncated) msg.truncated = true;
          if (messageId) msg.messageId = messageId;
          if (model) msg.model = model;
          out.messages.push(msg);
          break;
        }
        case "thinking":
        case "redacted_thinking": {
          const c = clip(str(b.thinking) ?? "", this.maxText);
          const msg: TranscriptMessageOf<"thinking"> = { kind: "thinking", ...base(), text: c.text };
          if (c.truncated) msg.truncated = true;
          if (messageId) msg.messageId = messageId;
          const d = int(line.thinkingDurationMs);
          if (d !== undefined) msg.durationMs = d;
          out.messages.push(msg);
          break;
        }
        case "tool_use":
        case "server_tool_use": {
          const toolUseId = str(b.id);
          const name = str(b.name);
          if (!toolUseId || !name) break;
          const input = clipInput(isObj(b.input) ? b.input : {});
          const msg: TranscriptMessageOf<"tool_use"> = {
            kind: "tool_use",
            ...base(),
            toolUseId,
            name,
            input: input.value as Obj,
          };
          if (input.truncated) msg.truncated = true;
          if (messageId) msg.messageId = messageId;
          out.messages.push(msg);
          break;
        }
        default:
          this.unknown(`assistant block "${String(b.type)}"`);
      }
    }
  }

  private system(line: Obj, base: BaseFn, out: NormalizedLineEx): void {
    const subtype = str(line.subtype) ?? "";
    const content = str(line.content);
    if (subtype === "compact_boundary") {
      const meta = isObj(line.compactMetadata) ? line.compactMetadata : {};
      const msg: TranscriptMessageOf<"compact_boundary"> = { kind: "compact_boundary", ...base() };
      const trigger = str(meta.trigger);
      if (trigger) msg.trigger = trigger;
      const pre = int(meta.preTokens);
      if (pre !== undefined) msg.preTokens = pre;
      const post = int(meta.postTokens);
      if (post !== undefined) msg.postTokens = post;
      const logical = str(line.logicalParentUuid);
      if (logical) msg.logicalParentUuid = logical;
      out.messages.push(msg);
      return;
    }
    if (subtype === "local_command") {
      out.messages.push(this.localCommand(content ?? "", base()));
      return;
    }
    if (SHOWN_SYSTEM_SUBTYPES.has(subtype)) {
      const msg: TranscriptMessageOf<"system"> = { kind: "system", ...base(), subtype };
      if (content) msg.text = clip(content, this.maxText).text;
      const d = int(line.durationMs);
      if (subtype === "turn_duration" && d !== undefined) msg.durationMs = d;
      out.messages.push(msg);
      return;
    }
    if (!HIDDEN_SYSTEM_SUBTYPES.has(subtype)) this.unknown(`system subtype "${subtype}"`);
  }
}

interface MessageBase {
  uuid: string;
  sessionId: string;
  ts: number;
  parentUuid?: string;
  agentId?: string;
}
type BaseFn = () => MessageBase;

/** Parse one raw jsonl line (string) and normalize it; malformed JSON yields an empty result. */
export function normalizeRaw(
  normalizer: TranscriptNormalizer,
  raw: string,
  ctx: LineContext,
): { parsed: unknown; line: NormalizedLineEx } | undefined {
  if (raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const line = normalizer.normalizeLine(parsed, ctx) as NormalizedLineEx;
  if (!line.toolResults) line.toolResults = [];
  return { parsed, line };
}
