/**
 * Reading transcript files: whole-file parse (paging, lineage) with a small stat-keyed cache, and the
 * incremental byte-offset tail used by the watcher (ADR 0001 D24).
 */
import { closeSync, openSync, readSync, type Stats, statSync } from "node:fs";
import type { TranscriptMessage } from "@ccx/protocol";
import type { LineContext, TaskNotification, TranscriptNormalizer } from "../interfaces";
import { type NormalizedLineEx, normalizeRaw, type ToolResultFact } from "./normalize";

/** One parsed jsonl line (lines that fail to parse are dropped). */
export interface ParsedEntry {
  /** Position among parsed lines, file order. */
  index: number;
  type?: string;
  uuid?: string;
  parentUuid?: string;
  logicalParentUuid?: string;
  ts?: number;
  messages: TranscriptMessage[];
  compactSummary?: NormalizedLineEx["compactSummary"];
}

export interface ParsedTranscript {
  path: string;
  sessionId: string;
  agentId?: string;
  entries: ParsedEntry[];
  byUuid: Map<string, ParsedEntry>;
  /** Every line uuid (message and non-message lines). */
  uuids: Set<string>;
  /** Union of all `derived-from` entries, unique by id+via, first-seen order (order is not stable, D5). */
  derivedFrom: { id: string; via: string }[];
  /** uuid of the first user/assistant/system line (D5.2), else of the first line with a uuid. */
  firstMessageUuid?: string;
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

/** Accumulates normalized lines into a ParsedTranscript. */
export class TranscriptAccumulator {
  readonly result: ParsedTranscript;
  private titleRank = 0;
  private firstAny?: string;
  private readonly derivedKeys = new Set<string>();

  constructor(path: string, ctx: LineContext) {
    this.result = {
      path,
      sessionId: ctx.sessionId,
      entries: [],
      byUuid: new Map(),
      uuids: new Set(),
      derivedFrom: [],
      notifications: [],
      toolResults: [],
      size: 0,
    };
    if (ctx.agentId) this.result.agentId = ctx.agentId;
  }

  add(line: NormalizedLineEx): ParsedEntry {
    const r = this.result;
    const entry: ParsedEntry = { index: r.entries.length, messages: line.messages };
    if (line.type !== undefined) entry.type = line.type;
    if (line.ts !== undefined) entry.ts = line.ts;
    if (line.compactSummary) entry.compactSummary = line.compactSummary;
    if (line.chain) {
      entry.uuid = line.chain.uuid;
      if (line.chain.parentUuid) entry.parentUuid = line.chain.parentUuid;
      if (line.chain.logicalParentUuid) entry.logicalParentUuid = line.chain.logicalParentUuid;
      // A uuid seen twice (file rewritten in place) keeps its first position.
      if (!r.byUuid.has(entry.uuid)) r.byUuid.set(entry.uuid, entry);
      r.uuids.add(entry.uuid);
      this.firstAny ??= entry.uuid;
      if (r.firstMessageUuid === undefined && line.type !== undefined && MESSAGE_TYPES.has(line.type)) {
        r.firstMessageUuid = entry.uuid;
      }
    }
    r.entries.push(entry);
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
    for (const n of line.notifications)
      r.notifications.push(line.ts === undefined ? { notification: n } : { notification: n, ts: line.ts });
    for (const t of line.toolResults) r.toolResults.push(line.ts === undefined ? t : { ...t, ts: line.ts });
    return entry;
  }

  finish(size: number): ParsedTranscript {
    if (this.result.firstMessageUuid === undefined && this.firstAny !== undefined) {
      this.result.firstMessageUuid = this.firstAny;
    }
    this.result.size = size;
    return this.result;
  }
}

/** Parse complete lines of `text` (a trailing partial line is ignored). */
export function parseTranscriptText(
  text: string,
  path: string,
  ctx: LineContext,
  normalizer: TranscriptNormalizer,
): ParsedTranscript {
  const acc = new TranscriptAccumulator(path, ctx);
  const end = text.lastIndexOf("\n");
  const complete = end < 0 ? "" : text.slice(0, end);
  for (const raw of complete.split("\n")) {
    const n = normalizeRaw(normalizer, raw, ctx);
    if (n) acc.add(n.line);
  }
  return acc.finish(Buffer.byteLength(complete) + (end < 0 ? 0 : 1));
}

interface CacheEntry {
  ino: number;
  size: number;
  mtimeMs: number;
  agentId?: string;
  parsed: ParsedTranscript;
}

/** Whole-file parses keyed by path and (ino, size, mtime); LRU-bounded. */
export class TranscriptFileCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly normalizer: TranscriptNormalizer,
    private readonly max = 16,
  ) {}

  /** undefined when the file does not exist or cannot be read. */
  async read(path: string, ctx: LineContext): Promise<ParsedTranscript | undefined> {
    let st: Stats;
    try {
      st = statSync(path);
    } catch {
      return undefined;
    }
    if (!st.isFile()) return undefined;
    const hit = this.entries.get(path);
    if (
      hit &&
      hit.ino === st.ino &&
      hit.size === st.size &&
      hit.mtimeMs === st.mtimeMs &&
      hit.parsed.sessionId === ctx.sessionId &&
      hit.agentId === ctx.agentId
    ) {
      this.entries.delete(path);
      this.entries.set(path, hit);
      return hit.parsed;
    }
    let text: string;
    try {
      text = await Bun.file(path).text();
    } catch {
      return undefined;
    }
    const parsed = parseTranscriptText(text, path, ctx, this.normalizer);
    const entry: CacheEntry = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, parsed };
    if (ctx.agentId) entry.agentId = ctx.agentId;
    this.entries.delete(path);
    this.entries.set(path, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return parsed;
  }

  invalidate(path: string): void {
    this.entries.delete(path);
  }
}

/** Read limits for one tail step. */
export const TAIL_CHUNK_BYTES = 1 << 20;
/** A single line longer than this is dropped (api-request-blob lines can be huge, D24). */
export const MAX_LINE_BYTES = 64 << 20;

export interface TailRead {
  /** Complete lines, decoded. */
  lines: string[];
  /** The file was replaced (new inode) or truncated: reading restarted at offset 0. */
  reset: boolean;
  /** Lines over MAX_LINE_BYTES that were skipped. */
  dropped: number;
}

/**
 * Incremental reader of one append-only file: byte offset + partial-line buffer. Detects rotation
 * (inode change) and truncation (size < offset) and restarts from 0; callers dedupe by uuid.
 */
export class FileTail {
  offset: number;
  private ino: number | undefined;
  private partial: Buffer[] = [];
  private partialBytes = 0;
  private skippingLongLine = false;

  constructor(
    readonly path: string,
    startOffset = 0,
    ino?: number,
  ) {
    this.offset = startOffset;
    this.ino = ino;
  }

  get inode(): number | undefined {
    return this.ino;
  }

  /** Read whatever was appended since the last call. Missing file → no lines. */
  read(): TailRead {
    const out: TailRead = { lines: [], reset: false, dropped: 0 };
    let st: Stats;
    try {
      st = statSync(this.path);
    } catch {
      return out;
    }
    if (!st.isFile()) return out;
    if ((this.ino !== undefined && st.ino !== this.ino) || st.size < this.offset) {
      out.reset = true;
      this.offset = 0;
      this.partial = [];
      this.partialBytes = 0;
      this.skippingLongLine = false;
    }
    this.ino = st.ino;
    if (st.size === this.offset) return out;
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch {
      return out;
    }
    try {
      const buf = Buffer.allocUnsafe(TAIL_CHUNK_BYTES);
      while (this.offset < st.size) {
        const want = Math.min(TAIL_CHUNK_BYTES, st.size - this.offset);
        const got = readSync(fd, buf, 0, want, this.offset);
        if (got <= 0) break;
        this.offset += got;
        this.consume(buf.subarray(0, got), out);
      }
    } finally {
      closeSync(fd);
    }
    return out;
  }

  private consume(chunk: Buffer, out: TailRead): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) break;
      const piece = chunk.subarray(start, nl);
      if (this.skippingLongLine) {
        this.skippingLongLine = false;
        out.dropped++;
      } else if (this.partialBytes === 0) {
        out.lines.push(piece.toString("utf8"));
      } else {
        this.partial.push(Buffer.from(piece));
        out.lines.push(Buffer.concat(this.partial).toString("utf8"));
        this.partial = [];
        this.partialBytes = 0;
      }
      start = nl + 1;
    }
    if (start < chunk.length && !this.skippingLongLine) {
      const rest = chunk.subarray(start);
      this.partial.push(Buffer.from(rest));
      this.partialBytes += rest.length;
      if (this.partialBytes > MAX_LINE_BYTES) {
        this.partial = [];
        this.partialBytes = 0;
        this.skippingLongLine = true;
      }
    }
  }
}
