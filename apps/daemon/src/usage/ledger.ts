/**
 * `$CCX_HOME/usage.db`: every request of the histories read so far, so that gigabytes are read once and then only what is
 * new in them. What an agent has deleted since stays counted. Nothing but figures, model names and session ids is kept;
 * the file can be deleted, the next look reads everything again.
 *
 * Written by the scan (its own process, scan.ts), read by the daemon.
 */
import { Database } from "bun:sqlite";
import type { Used } from "./prices";
import type { UsageRecord } from "./records";

export const AGENTS = ["claude", "codex"] as const;
export type UsageAgentId = (typeof AGENTS)[number];

const VERSION = 1;
/** Every time zone starts its days and hours on one of these. */
const QUARTER_MS = 15 * 60_000;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS names (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY, inode INTEGER NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
  offset INTEGER NOT NULL, state TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS used (
  key INTEGER PRIMARY KEY, at INTEGER NOT NULL, agent INTEGER NOT NULL, model INTEGER NOT NULL, session INTEGER NOT NULL,
  input INTEGER NOT NULL, cacheRead INTEGER NOT NULL, cacheWrite INTEGER NOT NULL, cacheWrite1h INTEGER NOT NULL,
  output INTEGER NOT NULL, fast INTEGER NOT NULL, long INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS used_at ON used (at);
CREATE TABLE IF NOT EXISTS scan (id INTEGER PRIMARY KEY CHECK (id = 1), done INTEGER NOT NULL, total INTEGER NOT NULL, finished INTEGER) STRICT;
INSERT OR IGNORE INTO scan VALUES (1, 0, 0, NULL);
`;

export interface SeenFile {
  inode: number;
  size: number;
  mtime: number;
  /** Everything before it is counted. */
  offset: number;
  state?: string;
}

/** Used by one session with one model; several can be of the same bucket. */
export interface UsedRow extends Used {
  /** Start of the bucket, Unix epoch milliseconds. */
  at: number;
  agent: UsageAgentId;
  model: string;
  session: string;
}

export class Ledger {
  private readonly db: Database;
  private readonly names = new Map<string, number>();

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
    const { user_version: version } = this.db.query("PRAGMA user_version").get() as { user_version: number };
    if (version !== VERSION) {
      // Of another version: it is read again from the histories.
      this.db.exec(
        "DROP TABLE IF EXISTS used; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS scan; DROP TABLE IF EXISTS names;",
      );
      this.db.exec(`PRAGMA user_version = ${VERSION}`);
    }
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  seen(path: string): SeenFile | undefined {
    return (
      (this.db.query("SELECT inode, size, mtime, offset, state FROM files WHERE path = ?").get(path) as SeenFile) ??
      undefined
    );
  }

  /** What a file said since the last time, and how far it was read: both or neither. */
  add(agent: UsageAgentId, path: string, file: SeenFile, records: readonly UsageRecord[]): void {
    const put = this.db.query(
      `INSERT INTO used VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET input = max(input, excluded.input), cacheRead = max(cacheRead, excluded.cacheRead),
         cacheWrite = max(cacheWrite, excluded.cacheWrite), cacheWrite1h = max(cacheWrite1h, excluded.cacheWrite1h),
         output = max(output, excluded.output)`,
    );
    this.db.transaction(() => {
      for (const r of records) {
        put.run(
          BigInt.asIntN(64, BigInt(Bun.hash(r.key))),
          ...[r.at, AGENTS.indexOf(agent), this.name(r.model), this.name(r.session)],
          ...[r.input, r.cacheRead, r.cacheWrite, r.cacheWrite1h, r.output, Number(r.fast), Number(r.long)],
        );
      }
      this.db
        .query("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?, ?)")
        .run(path, file.inode, file.size, file.mtime, file.offset, file.state ?? null);
    })();
  }

  private name(name: string): number {
    let id = this.names.get(name);
    if (id === undefined) {
      this.db.query("INSERT OR IGNORE INTO names (name) VALUES (?)").run(name);
      id = (this.db.query("SELECT id FROM names WHERE name = ?").get(name) as { id: number }).id;
      this.names.set(name, id);
    }
    return id;
  }

  progress(done: number, total: number, finished?: number): void {
    this.db
      .query("UPDATE scan SET done = ?, total = ?, finished = coalesce(?, finished)")
      .run(done, total, finished ?? null);
  }

  scan(): { done: number; total: number; finished: number | null } {
    return this.db.query("SELECT done, total, finished FROM scan").get() as ReturnType<Ledger["scan"]>;
  }

  /** From `from` on, in hours or in days of the Mac's time zone. */
  used(from: number, bucket: "hour" | "day"): UsedRow[] {
    const rows = this.db
      .query(
        `SELECT q * ${QUARTER_MS} AS at, agent, m.name AS model, s.name AS session, fast, long, sum(input) AS input,
           sum(cacheRead) AS cacheRead, sum(cacheWrite) AS cacheWrite, sum(cacheWrite1h) AS cacheWrite1h, sum(output) AS output
         FROM (SELECT *, at / ${QUARTER_MS} AS q FROM used WHERE at >= ?) u
           JOIN names m ON m.id = u.model JOIN names s ON s.id = u.session
         GROUP BY q, agent, u.model, u.session, fast, long`,
      )
      .all(from) as (Omit<UsedRow, "agent" | "fast" | "long"> & { agent: number; fast: number; long: number })[];
    return rows.map((r) => {
      const at = new Date(r.at);
      if (bucket === "day") at.setHours(0);
      at.setMinutes(0);
      return {
        ...r,
        at: at.getTime(),
        agent: AGENTS[r.agent] ?? "claude",
        fast: r.fast === 1,
        long: r.long === 1,
      };
    });
  }
}
