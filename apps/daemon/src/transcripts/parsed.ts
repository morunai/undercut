/**
 * What the daemon keeps of a parsed transcript: an index, one small entry per line with a uuid. The messages of a line
 * are kept only where they are likely to be asked for next (TranscriptFileCache); others are read again from their
 * place in the file.
 */
import type { TranscriptMessage } from "@ccx/protocol";
import type { LineContext, TaskNotification, TranscriptNormalizer } from "../interfaces";
import { type NormalizedLineEx, normalizeRaw, type ToolResultFact } from "./normalize";

/** One jsonl line that has a uuid (message and non-message lines). */
export interface ParsedEntry {
  /** Position among the lines with a uuid, file order. */
  index: number;
  uuid: string;
  parentUuid?: string;
  logicalParentUuid?: string;
  /** Where the line is in the file (bytes, without its newline). */
  start: number;
  length: number;
  /** Messages the line shows (0 for bookkeeping lines). */
  count: number;
  /** One of them is a prompt or a text reply (the "msg #N" of a fork point counts these). */
  talk: boolean;
  /** Position on the active branch (page.ts), -1 when never on it. */
  place: number;
  /** The messages, when they are kept in memory. */
  messages?: TranscriptMessage[];
}

export interface ParsedTranscript {
  path: string;
  sessionId: string;
  agentId?: string;
  /** Lines with a uuid, file order. The containers of one file grow in place: a later parse shares them. */
  entries: ParsedEntry[];
  byUuid: Map<string, ParsedEntry>;
  /** Every line uuid (message and non-message lines). */
  uuids: Set<string>;
  /** `isCompactSummary` lines by the uuid of the boundary they follow. */
  summaries: Map<string, NonNullable<NormalizedLineEx["compactSummary"]>>;
  /** Union of all `derived-from` entries, unique by id+via, first-seen order (order is not stable, D5). */
  derivedFrom: { id: string; via: string }[];
  /** uuid of the first user/assistant/system line (D5.2), else of the first line with a uuid. */
  firstMessageUuid?: string;
  /** Timestamp of that line. */
  firstMessageTs?: number;
  /** First `cwd` / `gitBranch` seen (D2: read cwd from the jsonl, never decode the dir name). */
  cwd?: string;
  gitBranch?: string;
  /** Latest title hint; custom-title wins over agent-name over ai-title. */
  title?: string;
  notifications: { notification: TaskNotification; ts?: number }[];
  toolResults: (ToolResultFact & { ts?: number })[];
  /** Bytes covered (complete lines only). */
  size: number;
}

const MESSAGE_TYPES = new Set(["user", "assistant", "system"]);
const TITLE_RANK: Record<string, number> = { "ai-title": 1, "agent-name": 2, "custom-title": 3 };
/** Rough size of an entry with its strings and its places in the maps (bytes). */
const ENTRY_BYTES = 320;

/** Accumulates normalized lines, in file order, into a ParsedTranscript. */
export class TranscriptAccumulator {
  private readonly result: ParsedTranscript;
  private titleRank = 0;
  private firstAny?: { uuid: string; ts?: number };
  private readonly derivedKeys = new Set<string>();
  /** Characters of the longer texts kept beside the entries. */
  private textChars = 0;

  constructor(path: string, ctx: LineContext) {
    this.result = {
      path,
      sessionId: ctx.sessionId,
      entries: [],
      byUuid: new Map(),
      uuids: new Set(),
      summaries: new Map(),
      derivedFrom: [],
      notifications: [],
      toolResults: [],
      size: 0,
    };
    if (ctx.agentId) this.result.agentId = ctx.agentId;
  }

  /** Memory held, without the messages (an estimate, bytes). */
  get bytes(): number {
    const r = this.result;
    return 1024 + ENTRY_BYTES * (r.entries.length + r.toolResults.length + r.notifications.length) + 2 * this.textChars;
  }

  /** Add one line that is at `start` in the file. Returns its entry when it has a uuid (without its messages). */
  add(line: NormalizedLineEx, start: number, length: number): ParsedEntry | undefined {
    const r = this.result;
    let entry: ParsedEntry | undefined;
    if (line.chain) {
      const { uuid, parentUuid, logicalParentUuid } = line.chain;
      entry = {
        index: r.entries.length,
        uuid,
        start,
        length,
        count: line.messages.length,
        talk: line.messages.some((m) => m.kind === "user" || m.kind === "assistant_text"),
        place: -1,
      };
      // One string per uuid: a line's parent is nearly always a line above.
      if (parentUuid) entry.parentUuid = r.byUuid.get(parentUuid)?.uuid ?? parentUuid;
      if (logicalParentUuid) entry.logicalParentUuid = r.byUuid.get(logicalParentUuid)?.uuid ?? logicalParentUuid;
      r.entries.push(entry);
      // A uuid seen twice (file rewritten in place) keeps its first position.
      if (!r.byUuid.has(uuid)) r.byUuid.set(uuid, entry);
      r.uuids.add(uuid);
      const first = line.ts === undefined ? { uuid } : { uuid, ts: line.ts };
      this.firstAny ??= first;
      if (r.firstMessageUuid === undefined && line.type !== undefined && MESSAGE_TYPES.has(line.type)) {
        r.firstMessageUuid = uuid;
        if (line.ts !== undefined) r.firstMessageTs = line.ts;
      }
    }
    if (line.compactSummary?.boundaryUuid) {
      r.summaries.set(line.compactSummary.boundaryUuid, line.compactSummary);
      this.textChars += line.compactSummary.text.length;
    }
    if (line.cwd && r.cwd === undefined) r.cwd = line.cwd;
    if (line.gitBranch && r.gitBranch === undefined) r.gitBranch = line.gitBranch;
    for (const m of line.meta) {
      if (m.kind === "derived_from") {
        for (const s of m.sessions) {
          const key = `${s.id}|${s.via}`;
          if (this.derivedKeys.has(key)) continue;
          this.derivedKeys.add(key);
          r.derivedFrom.push(s);
        }
      } else if (m.kind === "title") {
        const rank = TITLE_RANK[m.source] ?? 0;
        if (rank >= this.titleRank) {
          this.titleRank = rank;
          r.title = m.title;
        }
      }
    }
    for (const n of line.notifications) {
      this.textChars += (n.result?.length ?? 0) + (n.summary?.length ?? 0);
      r.notifications.push(line.ts === undefined ? { notification: n } : { notification: n, ts: line.ts });
    }
    for (const t of line.toolResults) r.toolResults.push(line.ts === undefined ? t : { ...t, ts: line.ts });
    return entry;
  }

  /** The transcript up to byte `size`. More lines may be added after it; an earlier snapshot keeps its own facts. */
  snapshot(size: number): ParsedTranscript {
    const out: ParsedTranscript = { ...this.result, size };
    if (out.firstMessageUuid === undefined && this.firstAny) {
      out.firstMessageUuid = this.firstAny.uuid;
      if (this.firstAny.ts !== undefined) out.firstMessageTs = this.firstAny.ts;
    }
    return out;
  }
}

/** Parse complete lines of `text` (a trailing partial line is ignored). Every entry keeps its messages. */
export function parseTranscriptText(
  text: string,
  path: string,
  ctx: LineContext,
  normalizer: TranscriptNormalizer,
): ParsedTranscript {
  const acc = new TranscriptAccumulator(path, ctx);
  let start = 0;
  let from = 0;
  for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n", from)) {
    const raw = text.slice(from, nl);
    const length = Buffer.byteLength(raw);
    const n = normalizeRaw(normalizer, raw, ctx);
    if (n) {
      const entry = acc.add(n.line, start, length);
      if (entry) entry.messages = n.line.messages;
    }
    start += length + 1;
    from = nl + 1;
  }
  return acc.snapshot(start);
}
