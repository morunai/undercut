/**
 * The conversation of a Codex thread as a transcript file, for everything that reads transcripts (chat, search,
 * read_threads): `$CCX_HOME/codex/history/<session>/<session>.jsonl`.
 *
 * A folder per session, not per thread: a conversation can move to another thread (`/fork` in the terminal, or opened
 * again elsewhere), and one id in two files would be ambiguous. Codex keeps the original; this copy goes with the thread.
 *
 * Append-only. Every line has the id of what it is made from, and what is there already is not written again, so the
 * same item may come twice: live, and when the link reads what it missed.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Line } from "./translate";

export function codexHistoryDir(ccxHome: string): string {
  return join(ccxHome, "codex", "history");
}

/** Of ids that become a file name. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function dropHistory(ccxHome: string, sessionId: string): void {
  if (SAFE_ID.test(sessionId)) rmSync(join(codexHistoryDir(ccxHome), sessionId), { recursive: true, force: true });
}

/** The first thing in every line, so that a long file need not be parsed to know what is in it. */
const ID_AT_START = /^\{"uuid":"([^"]+)"/;

export class CodexHistory {
  readonly path: string;
  private readonly known = new Set<string>();
  private last: string | undefined;
  private name: string | undefined;

  constructor(
    ccxHome: string,
    readonly sessionId: string,
    private readonly cwd: string,
  ) {
    if (!SAFE_ID.test(sessionId)) throw new Error(`unexpected conversation id "${sessionId}"`);
    this.path = join(codexHistoryDir(ccxHome), sessionId, `${sessionId}.jsonl`);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    let raw: Buffer;
    try {
      raw = readFileSync(this.path);
    } catch {
      return;
    }
    // A line cut off by a crash would swallow the next one.
    const end = raw.lastIndexOf(0x0a) + 1;
    if (end < raw.length) truncateSync(this.path, end);
    for (const line of raw.toString("utf8", 0, end).split("\n")) {
      const id = ID_AT_START.exec(line)?.[1];
      if (id) this.note(id);
      else if (line.startsWith('{"type":"ai-title"')) this.name = JSON.parse(line).aiTitle;
    }
  }

  has(uuid: string): boolean {
    return this.known.has(uuid);
  }

  /** Whether any of them was new. */
  add(lines: readonly Line[]): boolean {
    const fresh = this.place(lines);
    if (fresh !== "") appendFileSync(this.path, fresh, { mode: 0o600 });
    return fresh !== "";
  }

  /** The name Codex gave the conversation. Nothing before its first message: the file says that there is one. */
  title(name: string): void {
    if (name === "" || name === this.name || this.last === undefined) return;
    this.name = name;
    appendFileSync(this.path, `${JSON.stringify({ type: "ai-title", aiTitle: name, sessionId: this.sessionId })}\n`);
  }

  /** Codex took a part of the conversation back: the file has these lines from now on. */
  replace(lines: readonly Line[]): void {
    const name = this.name;
    this.known.clear();
    this.last = undefined;
    this.name = undefined;
    // A file says that there are messages.
    if (lines.length === 0) {
      rmSync(this.path, { force: true });
      return;
    }
    writeFileSync(`${this.path}.new`, this.place(lines), { mode: 0o600 });
    renameSync(`${this.path}.new`, this.path);
    if (name) this.title(name);
  }

  private place(lines: readonly Line[]): string {
    let out = "";
    for (const { uuid, at, ...line } of lines) {
      if (this.known.has(uuid)) continue;
      const { sessionId, cwd } = this;
      const place = { uuid, parentUuid: this.last ?? null, sessionId, cwd, timestamp: new Date(at).toISOString() };
      out += `${JSON.stringify({ ...place, ...line })}\n`;
      this.note(uuid);
    }
    return out;
  }

  private note(uuid: string): void {
    this.known.add(uuid);
    this.last = uuid;
  }
}
