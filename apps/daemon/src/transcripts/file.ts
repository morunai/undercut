/**
 * Reading transcript files: the incremental byte-offset tail used by the watcher (ADR 0001 D24). Whole transcripts
 * (paging, lineage) are parsed.ts and cache.ts.
 */
import { closeSync, openSync, readSync, type Stats, statSync } from "node:fs";

export { TranscriptFileCache } from "./cache";
export { type ParsedEntry, type ParsedTranscript, parseTranscriptText } from "./parsed";

/** Bytes per read call. */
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
  /** `maxBytes` ended the read before the end of the file: read again. */
  more?: true;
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

  /** Read what was appended since the last call, at most `maxBytes` of it. Missing file → no lines. */
  read(maxBytes = Number.POSITIVE_INFINITY): TailRead {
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
      const end = Math.min(st.size, this.offset + maxBytes);
      const buf = Buffer.allocUnsafe(Math.min(TAIL_CHUNK_BYTES, end - this.offset));
      while (this.offset < end) {
        const want = Math.min(buf.length, end - this.offset);
        const got = readSync(fd, buf, 0, want, this.offset);
        if (got <= 0) break;
        this.offset += got;
        this.consume(buf.subarray(0, got), out);
        if (this.offset === end && end < st.size) out.more = true;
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
