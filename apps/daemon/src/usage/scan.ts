/**
 * Reads what is new in the agents' histories into the ledger. A process of its own (`ccx usage-scan`, started by
 * service.ts): the first time it reads everything there is, often gigabytes, and the daemon must go on answering.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import { Ledger, type UsageAgentId } from "./ledger";
import {
  CLAUDE_MARK,
  CODEX_MARKS,
  type CodexState,
  claudeRecords,
  codexRecords,
  codexStart,
  type UsageRecord,
} from "./records";

export interface ScanPaths {
  ledger: string;
  /** `~/.claude/projects` and others like it. */
  claude: string[];
  /** `~/.codex` and others like it. */
  codex: string[];
}

interface File {
  agent: UsageAgentId;
  path: string;
  stat: Stats;
}

const CHUNK = 4 * 1024 * 1024;
/** Written down this often, so that a scan that is stopped has not read for nothing. */
const SAVE_EVERY = 64 * 1024 * 1024;
const NEWLINE = 0x0a;

function files(agent: UsageAgentId, dir: string): File[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true }) as string[];
  } catch {
    return []; // the agent was never used here
  }
  return names.flatMap((name) => {
    if (!/\.jsonl(\.zst)?$/.test(name)) return [];
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      return stat.isFile() ? [{ agent, path, stat }] : [];
    } catch {
      return []; // deleted meanwhile
    }
  });
}

/** The lines of `buf` with one of the marks, without decoding the others: most of a history is tool output. */
function* marked(buf: Buffer, marks: readonly string[]): Generator<string> {
  const next = marks.map((mark) => buf.indexOf(mark));
  for (let from = 0; ; ) {
    let hit = -1;
    for (const [i, mark] of marks.entries()) {
      if ((next[i] as number) >= 0 && (next[i] as number) < from) next[i] = buf.indexOf(mark, from);
      const at = next[i] as number;
      if (at >= 0 && (hit < 0 || at < hit)) hit = at;
    }
    if (hit < 0) return;
    const start = hit === 0 ? 0 : buf.lastIndexOf(NEWLINE, hit) + 1;
    const end = buf.indexOf(NEWLINE, hit);
    yield buf.toString("utf8", start, end < 0 ? buf.length : end);
    if (end < 0) return;
    from = end + 1;
  }
}

export function scan(paths: ScanPaths, now = Date.now()): void {
  const ledger = new Ledger(paths.ledger);
  try {
    const all = [
      ...paths.claude.flatMap((dir) => files("claude", dir)),
      ...paths.codex.flatMap((dir) => ["sessions", "archived_sessions"].flatMap((d) => files("codex", join(dir, d)))),
    ]
      // A fork or a resumed session copies what was before it: the older file is the one that used it.
      .sort((a, b) => a.stat.birthtimeMs - b.stat.birthtimeMs)
      .map((f) => ({ ...f, seen: ledger.seen(f.path) }))
      .filter(
        (f) =>
          f.seen?.size !== f.stat.size || f.seen.mtime !== Math.round(f.stat.mtimeMs) || f.seen.inode !== f.stat.ino,
      );
    const left = (f: (typeof all)[number]) => f.stat.size - resumeAt(f);
    const total = all.reduce((sum, f) => sum + left(f), 0);
    let done = 0;
    ledger.progress(0, total);
    for (const f of all) {
      try {
        read(ledger, f, resumeAt(f), (bytes) => ledger.progress(done + bytes, total));
      } catch (err) {
        // One that cannot be read must not keep the others from being counted.
        console.error(`usage: ${f.agent} history not read: ${err instanceof Error ? err.message : err}`);
      }
      done += left(f);
      if (left(f) > CHUNK) ledger.progress(done, total);
    }
    ledger.progress(total, total, now);
  } finally {
    ledger.close();
  }
}

/** Histories are only added to. One that is shorter now, or another file, is read from its start. */
function resumeAt(f: File & { seen?: { inode: number; offset: number } }): number {
  const more = f.seen && f.seen.inode === f.stat.ino && f.stat.size >= f.seen.offset && !f.path.endsWith(".zst");
  return more ? (f.seen?.offset ?? 0) : 0;
}

function read(
  ledger: Ledger,
  f: File & { seen?: { state?: string } },
  from: number,
  progress: (bytes: number) => void,
): void {
  const state: CodexState = from > 0 && f.seen?.state ? JSON.parse(f.seen.state) : codexStart();
  const marks = f.agent === "claude" ? [CLAUDE_MARK] : CODEX_MARKS;
  let records: UsageRecord[] = [];
  const take = (buf: Buffer) => {
    for (const line of marked(buf, marks))
      records.push(...(f.agent === "claude" ? claudeRecords(line) : codexRecords(line, state)));
  };
  const save = (offset: number, whole: boolean) => {
    const file = {
      inode: f.stat.ino,
      offset,
      // Not all of it yet: the next scan has to look at it again.
      size: whole ? f.stat.size : -1,
      mtime: Math.round(f.stat.mtimeMs),
      ...(f.agent === "codex" ? { state: JSON.stringify(state) } : {}),
    };
    ledger.add(f.agent, f.path, file, records);
    records = [];
  };
  if (f.path.endsWith(".zst")) {
    take(Buffer.from(Bun.zstdDecompressSync(readFileSync(f.path))));
    save(f.stat.size, true);
    return;
  }
  const fd = openSync(f.path, "r");
  try {
    let offset = from;
    let saved = from;
    let rest = Buffer.alloc(0);
    for (;;) {
      const chunk = Buffer.allocUnsafe(CHUNK);
      const n = readSync(fd, chunk, 0, CHUNK, offset + rest.length);
      if (n === 0) break;
      const buf = rest.length > 0 ? Buffer.concat([rest, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      // A line that is still being written is read the next time.
      const end = buf.lastIndexOf(NEWLINE) + 1;
      take(buf.subarray(0, end));
      offset += end;
      rest = Buffer.from(buf.subarray(end));
      if (offset - saved >= SAVE_EVERY) {
        save(offset, false);
        saved = offset;
        progress(offset - from);
      }
    }
    save(offset, true);
  } finally {
    closeSync(fd);
  }
}
