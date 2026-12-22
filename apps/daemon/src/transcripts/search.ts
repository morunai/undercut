/** Finding text in transcript files by their bytes: read in chunks, never decoded, never holding the event loop. */
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { readAsync } from "./slices";

const CHUNK_BYTES = 1 << 20;

export interface FoundAt {
  /** Byte position of the match, undefined when there is none. */
  at?: number;
  /** Position after the last newline before the match. */
  lineStart: number;
  /** Bytes covered: a later search of the grown file can go on from here. */
  searched: number;
}

/** First occurrence of `needle` at or after byte `from`. A match may straddle two chunks. */
export async function searchFile(fd: number, needle: Buffer, from = 0): Promise<FoundAt> {
  const size = fstatSync(fd).size;
  const overlap = needle.length - 1;
  const buf = Buffer.allocUnsafe(Math.max(0, Math.min(CHUNK_BYTES, size - from)) + overlap);
  let position = from;
  let lineStart = from;
  // Bytes of the previous chunk at the front of `buf`: a match may have begun there.
  let kept = 0;
  while (position < size) {
    const got = await readAsync(fd, buf, kept, Math.min(buf.length - kept, size - position), position);
    if (got <= 0) break;
    const chunk = buf.subarray(0, kept + got);
    const start = position - kept;
    const hit = chunk.indexOf(needle);
    const newline = hit < 0 ? chunk.lastIndexOf(0x0a) : hit === 0 ? -1 : chunk.lastIndexOf(0x0a, hit - 1);
    if (newline >= 0) lineStart = start + newline + 1;
    position += got;
    if (hit >= 0) return { at: start + hit, lineStart, searched: position };
    kept = Math.min(overlap, chunk.length);
    buf.copyWithin(0, chunk.length - kept, chunk.length);
  }
  return { lineStart, searched: position };
}

/** Bytes from `start` up to the next newline or the end of the file. */
async function lineFrom(fd: number, start: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let at = start; ; ) {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const got = await readAsync(fd, buf, 0, buf.length, at);
    if (got <= 0) break;
    const nl = buf.subarray(0, got).indexOf(0x0a);
    parts.push(buf.subarray(0, nl < 0 ? got : nl));
    if (nl >= 0) break;
    at += got;
  }
  return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
}

/**
 * The first line holding `needle` that `accept` turns into a value. `hint` is where the line probably is; what is
 * found there goes through `accept` as well.
 */
export async function findInLines<T>(
  path: string,
  needle: string,
  accept: (line: string) => T | undefined,
  hint?: { start: number; length: number },
): Promise<T | undefined> {
  const fd = openSync(path, "r");
  try {
    if (hint) {
      const line = Buffer.allocUnsafe(hint.length);
      const got = await readAsync(fd, line, 0, line.length, hint.start);
      const value = got === line.length ? accept(line.toString("utf8")) : undefined;
      if (value !== undefined) return value;
    }
    const bytes = Buffer.from(needle);
    for (let from = 0; ; ) {
      const found = await searchFile(fd, bytes, from);
      if (found.at === undefined) return undefined;
      const line = await lineFrom(fd, found.lineStart);
      const value = accept(line.toString("utf8"));
      if (value !== undefined) return value;
      from = found.lineStart + line.length;
    }
  } finally {
    closeSync(fd);
  }
}

/** How far a file without the uuid was searched, by path. */
type Searched = Map<string, { ino: number; to: number }>;

/** uuids and files remembered. */
const MAX_UUIDS = 500;
const MAX_FILES = 5000;
const SAVE_DELAY_MS = 5000;

/**
 * Whether a transcript holds a uuid. A file that did not is searched again only where it grew, also in the next run of
 * the daemon (`statePath`; losing that file costs one more search).
 */
export class UuidSearch {
  private without?: Map<string, Searched>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly statePath?: string) {}

  async includes(path: string, uuid: string): Promise<boolean> {
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const st = fstatSync(fd);
      const known = this.known().get(uuid)?.get(path);
      const needle = Buffer.from(uuid);
      let from = 0;
      if (known && known.ino === st.ino && known.to <= st.size) {
        if (known.to === st.size) return false;
        from = Math.max(0, known.to - needle.length + 1);
      }
      const found = await searchFile(fd, needle, from);
      if (found.at !== undefined) return true;
      // Less than one read: not worth remembering.
      if (found.searched > CHUNK_BYTES) this.remember(uuid, path, { ino: st.ino, to: found.searched });
      return false;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Write what a pending save holds back. */
  async flush(): Promise<void> {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.save();
  }

  private remember(uuid: string, path: string, seen: { ino: number; to: number }): void {
    const all = this.known();
    const files: Searched = all.get(uuid) ?? new Map();
    // Newest last.
    all.delete(uuid);
    all.set(uuid, files.set(path, seen));
    let count = 0;
    for (const f of all.values()) count += f.size;
    for (const [oldest, f] of all) {
      if (all.size === 1 || (all.size <= MAX_UUIDS && count <= MAX_FILES)) break;
      all.delete(oldest);
      count -= f.size;
    }
    if (!this.statePath || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.save();
    }, SAVE_DELAY_MS);
    this.timer.unref?.();
  }

  private known(): Map<string, Searched> {
    if (this.without) return this.without;
    this.without = new Map();
    if (!this.statePath) return this.without;
    try {
      const saved = JSON.parse(readFileSync(this.statePath, "utf8")) as Record<string, Record<string, unknown>>;
      for (const [uuid, files] of Object.entries(saved)) {
        const searched: Searched = new Map();
        for (const [path, seen] of Object.entries(files)) {
          const [ino, to] = Array.isArray(seen) ? seen : [];
          if (Number.isSafeInteger(ino) && Number.isSafeInteger(to)) searched.set(path, { ino, to });
        }
        this.without.set(uuid, searched);
      }
    } catch {
      // First run, or a damaged file: everything is searched again.
    }
    return this.without;
  }

  private async save(): Promise<void> {
    if (!this.statePath || !this.without) return;
    const all: Record<string, Record<string, [number, number]>> = {};
    for (const [uuid, files] of this.without) {
      all[uuid] = Object.fromEntries([...files].map(([path, { ino, to }]) => [path, [ino, to]]));
    }
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
      await rename(tmp, this.statePath);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
}
