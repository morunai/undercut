/**
 * Parsed transcripts by path. A file that only grew is parsed from where the last read ended; anything else that
 * happened to it (another inode, a truncation, a rewrite) parses it again from the start. Files are read in chunks and
 * the event loop runs between them.
 */
import { closeSync, fstatSync, openSync, readSync, type Stats, statSync } from "node:fs";
import type { TranscriptMessage } from "@ccx/protocol";
import type { LineContext, TranscriptNormalizer } from "../interfaces";
import { normalizeRaw } from "./normalize";
import { type ParsedEntry, type ParsedTranscript, parseTranscriptText, TranscriptAccumulator } from "./parsed";
import { readAsync, WorkSlice } from "./slices";

/** Read and parsed without a pause: about a millisecond. */
const CHUNK_BYTES = 512 << 10;
/** An append up to this size is read at once: it takes less time than one trip through the thread pool. */
const SMALL_READ_BYTES = 128 << 10;
/** Bytes before the read position that must be unchanged when a file is taken for one that only grew. */
const TAIL_CHECK_BYTES = 4096;
/** Messages kept per file (bytes of their lines): the newest ones and the ones asked for last, several pages. */
const HELD_BYTES = 3 << 20;
/** What a line counts for at most: long texts are cut and image data is never in a message. */
const HELD_LINE_MAX = 64 << 10;
/** Two lines this close are read together. */
const READ_GAP_BYTES = 64 << 10;

const EMPTY = Buffer.alloc(0);

interface CachedFile {
  ctx: LineContext;
  ino: number;
  /** Size and mtime at the last read; size -1 while (or after) a read did not get to the end. */
  size: number;
  mtimeMs: number;
  acc: TranscriptAccumulator;
  parsed: ParsedTranscript;
  /** End of the last complete line. */
  offset: number;
  /** The bytes before `offset`. */
  tail: Buffer;
  /** The file changed while it was read: maybe a mix of two versions, so it is not extended. */
  raced: boolean;
  held: HeldMessages;
}

/** The entries of one file whose messages are in memory, oldest use first. */
class HeldMessages {
  private queue: ParsedEntry[] = [];
  private first = 0;
  bytes = 0;

  hold(entry: ParsedEntry, messages: TranscriptMessage[]): void {
    if (entry.count === 0) return;
    if (!entry.messages) {
      this.queue.push(entry);
      this.bytes += Math.min(entry.length, HELD_LINE_MAX);
    }
    entry.messages = messages;
    while (this.bytes > HELD_BYTES) {
      const old = this.queue[this.first++] as ParsedEntry;
      old.messages = undefined;
      this.bytes -= Math.min(old.length, HELD_LINE_MAX);
    }
    if (this.first > 1024 && this.first * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.first);
      this.first = 0;
    }
  }
}

export interface TranscriptCacheLimits {
  files: number;
  /** Estimated memory of all entries together. */
  bytes: number;
}

export class TranscriptFileCache {
  private readonly files = new Map<string, CachedFile>();
  /** Reads under way: one at a time per path, others wait for it and then look again. */
  private readonly reading = new Map<string, Promise<void>>();
  private readonly limits: TranscriptCacheLimits;

  constructor(
    private readonly normalizer: TranscriptNormalizer,
    limits: Partial<TranscriptCacheLimits> | number = {},
  ) {
    this.limits = { files: 256, bytes: 64 << 20, ...(typeof limits === "number" ? { files: limits } : limits) };
  }

  /** The transcript as it is now. undefined when the file does not exist or cannot be read. */
  async read(path: string, ctx: LineContext): Promise<ParsedTranscript | undefined> {
    for (;;) {
      const st = stat(path);
      if (!st?.isFile()) return undefined;
      const hit = this.files.get(path);
      if (hit && hit.ino === st.ino && hit.size === st.size && hit.mtimeMs === st.mtimeMs && sameCtx(hit.ctx, ctx)) {
        this.files.delete(path);
        this.files.set(path, hit);
        return hit.parsed;
      }
      const running = this.reading.get(path);
      if (!running) break;
      await running;
    }
    const work = this.refresh(path, ctx);
    const done = () => {
      this.reading.delete(path);
    };
    this.reading.set(path, work.then(done, done));
    return work;
  }

  /**
   * The messages of `entries` (from `parsed`), read again where they are not in memory. undefined when the file is no
   * longer the one that was parsed: read() it again.
   */
  async messages(
    parsed: ParsedTranscript,
    entries: readonly ParsedEntry[],
  ): Promise<TranscriptMessage[][] | undefined> {
    const out = entries.map((e) => (e.count === 0 ? [] : e.messages));
    const missing: number[] = [];
    for (const [i, m] of out.entries()) if (!m) missing.push(i);
    if (missing.length === 0) return out as TranscriptMessage[][];
    missing.sort((a, b) => (entries[a] as ParsedEntry).start - (entries[b] as ParsedEntry).start);

    const file = this.files.get(parsed.path);
    const held = file?.parsed.entries === parsed.entries ? file.held : undefined;
    const ctx: LineContext = { sessionId: parsed.sessionId };
    if (parsed.agentId) ctx.agentId = parsed.agentId;
    const slice = new WorkSlice();
    let fd: number | undefined;
    try {
      fd = openSync(parsed.path, "r");
      for (let i = 0; i < missing.length; ) {
        // Neighbours in one read.
        const start = (entries[missing[i] as number] as ParsedEntry).start;
        let end = start;
        let next = i;
        for (; next < missing.length; next++) {
          const e = entries[missing[next] as number] as ParsedEntry;
          if (next > i && (e.start - end > READ_GAP_BYTES || e.start + e.length - start > CHUNK_BYTES)) break;
          end = e.start + e.length;
        }
        const buf = Buffer.allocUnsafe(end - start);
        for (let have = 0; have < buf.length; ) {
          const got = await readAsync(fd, buf, have, buf.length - have, start + have);
          if (got <= 0) return undefined;
          have += got;
        }
        for (; i < next; i++) {
          const at = missing[i] as number;
          const e = entries[at] as ParsedEntry;
          const n = normalizeRaw(
            this.normalizer,
            buf.toString("utf8", e.start - start, e.start - start + e.length),
            ctx,
          );
          if (n?.line.chain?.uuid !== e.uuid) return undefined;
          out[at] = n.line.messages;
          held?.hold(e, n.line.messages);
          await slice.pause();
        }
      }
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return out as TranscriptMessage[][];
  }

  /** A parse of the file as it is now that holds every message and stays out of the cache. */
  async readWhole(path: string, ctx: LineContext): Promise<ParsedTranscript | undefined> {
    try {
      return parseTranscriptText(await Bun.file(path).text(), path, ctx, this.normalizer);
    } catch {
      return undefined;
    }
  }

  /** Where a line was at the last read, without reading the file now: a hint, the caller checks what is there. */
  place(path: string, uuid: string): { start: number; length: number } | undefined {
    return this.files.get(path)?.parsed.byUuid.get(uuid);
  }

  /** `st` is the file now. The same size with another mtime is an edit in place, which later appends would hide. */
  changed(path: string, st: Stats): void {
    const file = this.files.get(path);
    if (file && file.ino === st.ino && file.size === st.size && file.mtimeMs !== st.mtimeMs) this.files.delete(path);
  }

  private async refresh(path: string, ctx: LineContext): Promise<ParsedTranscript | undefined> {
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const st = fstatSync(fd);
      if (!st.isFile()) return undefined;
      const known = this.files.get(path);
      this.files.delete(path);
      const file = known && sameCtx(known.ctx, ctx) && grew(known, st, fd) ? known : emptyFile(path, ctx, st);
      const small = st.size - file.offset <= SMALL_READ_BYTES;
      const complete = await this.extend(file, fd, st.size, small);
      // One read sees one version of the file. Several may not.
      const after = small ? st : fstatSync(fd);
      file.raced = after.size !== st.size || after.mtimeMs !== st.mtimeMs;
      file.size = complete ? st.size : -1;
      file.mtimeMs = st.mtimeMs;
      file.tail = Buffer.allocUnsafeSlow(Math.min(TAIL_CHECK_BYTES, file.offset));
      if (readSync(fd, file.tail, 0, file.tail.length, file.offset - file.tail.length) !== file.tail.length) {
        file.raced = true;
      }
      file.parsed = file.acc.snapshot(file.offset);
      this.files.set(path, file);
      this.evict();
      return file.parsed;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Parse the complete lines between the end of the last read and `size`. false when the file ended before it. */
  private async extend(file: CachedFile, fd: number, size: number, small: boolean): Promise<boolean> {
    // Of a large file only the messages at its end are kept: they are the first page.
    const holdFrom = size - HELD_BYTES;
    let buf = size > file.offset ? Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - file.offset)) : EMPTY;
    let have = 0;
    while (file.offset + have < size) {
      if (have === buf.length) {
        // One line longer than the buffer.
        const larger = Buffer.allocUnsafe(Math.min(buf.length * 2, size - file.offset));
        buf.copy(larger, 0, 0, have);
        buf = larger;
      }
      const at = file.offset + have;
      // The buffer may have grown for a long line: what follows that line still comes in chunks.
      const want = Math.min(CHUNK_BYTES, buf.length - have, size - at);
      const got = small ? readSync(fd, buf, have, want, at) : await readAsync(fd, buf, have, want, at);
      if (got <= 0) return false;
      const chunk = buf.subarray(0, have + got);
      let start = 0;
      for (let nl = chunk.indexOf(0x0a, have); nl >= 0; nl = chunk.indexOf(0x0a, start)) {
        // A byte order mark is not part of the first line.
        const from = file.offset + start === 0 && nl >= 3 && chunk.readUIntBE(0, 3) === 0xefbbbf ? 3 : start;
        const n = normalizeRaw(this.normalizer, chunk.toString("utf8", from, nl), file.ctx);
        if (n) {
          const entry = file.acc.add(n.line, file.offset + from, nl - from);
          if (entry && entry.start >= holdFrom) file.held.hold(entry, n.line.messages);
        }
        start = nl + 1;
      }
      buf.copyWithin(0, start, chunk.length);
      have = chunk.length - start;
      file.offset += start;
    }
    return true;
  }

  private evict(): void {
    let bytes = 0;
    for (const f of this.files.values()) bytes += f.acc.bytes + f.held.bytes;
    for (const [path, f] of this.files) {
      if (this.files.size <= 1 || (this.files.size <= this.limits.files && bytes <= this.limits.bytes)) return;
      this.files.delete(path);
      bytes -= f.acc.bytes + f.held.bytes;
    }
  }
}

function emptyFile(path: string, ctx: LineContext, st: Stats): CachedFile {
  const acc = new TranscriptAccumulator(path, ctx);
  return {
    ctx: { ...ctx },
    ino: st.ino,
    size: -1,
    mtimeMs: 0,
    acc,
    parsed: acc.snapshot(0),
    offset: 0,
    tail: EMPTY,
    raced: false,
    held: new HeldMessages(),
  };
}

/** The file behind `fd` is the one read before, with more at its end. */
function grew(file: CachedFile, st: Stats, fd: number): boolean {
  if (file.raced || file.size < 0 || file.ino !== st.ino || st.size <= file.size) return false;
  const now = Buffer.allocUnsafe(file.tail.length);
  return readSync(fd, now, 0, now.length, file.offset - now.length) === now.length && now.equals(file.tail);
}

const sameCtx = (a: LineContext, b: LineContext): boolean => a.sessionId === b.sessionId && a.agentId === b.agentId;

function stat(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}
