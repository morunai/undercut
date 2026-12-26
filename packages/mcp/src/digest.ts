import type { TranscriptMessage, TranscriptPage } from "@ccx/protocol";
import { CcxError } from "./daemon-api";
import { statusLabel } from "./format";
import type { Thread } from "./types";

/** What is kept of the newest message, and of each one before it. */
const LAST_MAX = 2000;
const EARLIER_MAX = 600;
const TOOL_MAX = 120;

type Said = Extract<TranscriptMessage, { kind: "user" | "assistant_text" }>;
type ToolUse = Extract<TranscriptMessage, { kind: "tool_use" }>;

/** The end of a conversation: what was said last and what Claude ran after that. */
export interface Digest {
  /** Oldest first. */
  said: Said[];
  /** The user's newest prompt, when it is further back than `said`. */
  asked?: Said;
  /** Tool calls after the newest entry of `said`, oldest first. */
  toolsSince: ToolUse[];
  /** Time of the newest message of any kind. */
  lastAt?: number;
}

function isSaid(m: TranscriptMessage): m is Said {
  return (m.kind === "user" || m.kind === "assistant_text") && m.text.trim() !== "";
}

export function digest(messages: TranscriptMessage[], count: number): Digest {
  const all = messages.filter(isSaid);
  const said = all.slice(-count);
  const newest = said.at(-1);
  const after = newest ? messages.slice(messages.lastIndexOf(newest) + 1) : messages;
  const d: Digest = { said, toolsSince: after.filter((m): m is ToolUse => m.kind === "tool_use") };
  const asked = all.findLast((m) => m.kind === "user");
  if (asked && !said.some((m) => m.kind === "user")) d.asked = asked;
  const last = messages.at(-1);
  if (last) d.lastAt = last.ts;
  return d;
}

/** Pages read per thread at most: a long run of tool calls can fill several without a word in them. */
const PAGES_MAX = 5;

/** Reads back from the end until there are `count` things said and the prompt they answer. */
export async function readDigest(page: (cursor?: string) => Promise<TranscriptPage>, count: number): Promise<Digest> {
  let messages: TranscriptMessage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < PAGES_MAX; i++) {
    const p = await page(cursor);
    messages = [...p.messages, ...messages];
    cursor = p.nextCursor;
    const said = messages.filter(isSaid);
    if (!cursor || (said.length >= count && said.some((m) => m.kind === "user"))) break;
  }
  return digest(messages, count);
}

/** Text of another session: without control characters, cut in the middle so that its end stays. */
function clip(text: string, max: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is removed
  const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (clean.length <= max) return clean;
  const head = Math.floor(max / 3);
  return `${clean.slice(0, head).trimEnd()} […] ${clean.slice(head - max).trimStart()}`;
}

function oneLine(text: string, max: number): string {
  const line = clip(text.replace(/\s+/g, " "), Number.POSITIVE_INFINITY);
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export function ago(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

function toolLine(t: ToolUse): string {
  const input = t.input as Record<string, unknown>;
  const detail = [input.description, input.command, input.file_path, input.pattern].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  return detail ? `${t.name} (${oneLine(detail, TOOL_MAX)})` : t.name;
}

const indent = (s: string) => s.replace(/\n/g, "\n    ");

export function renderDigest(t: Thread, project: string | undefined, d: Digest, now: number): string {
  const lines = [`## ${oneLine(t.title || "(untitled)", 200)} [${statusLabel(t.status)}] (id ${t.id})`];
  const where = [
    project ? `project ${project}` : "",
    t.branch ? `branch ${t.branch}` : "",
    d.lastAt === undefined ? "" : `last activity ${ago(now - d.lastAt)}`,
  ].filter(Boolean);
  if (where.length) lines.push(where.join(" · "));
  if (t.statusNote) lines.push(`note: ${oneLine(t.statusNote, 200)}`);
  if (t.pendingInput) lines.push(`waiting for the user: ${oneLine(t.pendingInput.text, 300)}`);
  const agent = t.agent === "codex" ? "Codex" : "Claude";
  const entry = (m: Said, max: number) =>
    `  ${m.kind === "user" ? "User" : agent} (${ago(now - m.ts)}): ${indent(clip(m.text, max))}`;
  if (d.asked) lines.push(entry(d.asked, EARLIER_MAX), "  […]");
  d.said.forEach((m, i) => {
    lines.push(entry(m, i === d.said.length - 1 ? LAST_MAX : EARLIER_MAX));
  });
  const lastTool = d.toolsSince.at(-1);
  if (lastTool) {
    const n = d.toolsSince.length;
    lines.push(`  Since then: ${n} tool call${n === 1 ? "" : "s"}, the last one ${toolLine(lastTool)}`);
  }
  if (!d.said.length && !lastTool) lines.push(`  (no ${agent} conversation in this thread)`);
  return lines.join("\n");
}

/** A thread by id, else by title: the whole title first, then a part of it. */
export function resolveThread(threads: Thread[], ref: string): Thread {
  const q = ref.trim();
  const byId = threads.find((t) => t.id === q);
  if (byId) return byId;
  const lower = q.toLocaleLowerCase();
  if (lower) {
    for (const match of [(s: string) => s === lower, (s: string) => s.includes(lower)]) {
      const hits = threads.filter((t) => match(t.title.toLocaleLowerCase()));
      const [only] = hits;
      if (only && hits.length === 1) return only;
      if (hits.length > 1) {
        const some = hits.slice(0, 8).map((t) => `${oneLine(t.title, 80)} (id ${t.id})`);
        throw new CcxError("not_found", `"${q}" matches ${hits.length} threads: ${some.join(", ")}. Pass the id.`);
      }
    }
  }
  throw new CcxError("not_found", `No ccx thread matches "${q}". See list_threads.`);
}
