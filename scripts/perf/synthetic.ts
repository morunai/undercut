/**
 * Synthetic Claude Code transcripts for the daemon scenarios, shaped like fixtures/transcripts (2.1.346): user
 * prompts, thinking, text, tool calls with their results (and the `toolUseResult` copy of them), attachments,
 * bookkeeping lines without a uuid, and a screenshot now and then. About 2.9 KB per line, one parent chain. The text has
 * the few non-ASCII characters real transcripts have (they decide how a runtime stores the decoded file).
 *
 * Everything comes from a seeded generator: the same seed writes the same bytes in every run.
 */
import { closeSync, mkdirSync, openSync, utimesSync, writeSync } from "node:fs";
import { dirname } from "node:path";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROSE = [
  "The handler reads the whole file on every request, so the cost grows with the length of the session.",
  "I'll check the callers first, then change the signature — nothing outside this module depends on it.",
  "**Summary**\n\n- `readSession` keeps its contract\n- the cache key now includes the inode\n- two tests cover the race",
  "That test fails on main too: the timer fires before the watcher is armed. Let me confirm with a smaller case.",
  "✓ Done. The three call sites use the new helper, and the old one is gone.",
];
const CODE = [
  "export async function load(path: string, opts: LoadOptions = {}): Promise<Result | undefined> {",
  "  const entry = this.entries.get(path);",
  "  if (entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) return entry.value;",
  "  // The file may be replaced while it is read: compare the inode again before the result is kept.",
  '  for (const line of text.split("\\n")) if (line !== "") out.push(parse(line));',
  "    throw new Error(`the file is empty: (expected at least one line, see the log)`);",
  "(pass) store > keeps the newest entry when two writers race [3.12ms]",
  "  }",
  "",
];

/** One session: `line()` is the next jsonl line of an endless conversation. */
export class SyntheticSession {
  /** uuid of the newest line that shows a message. */
  lastUuid: string | undefined;
  private readonly random: () => number;
  private readonly queue: Record<string, unknown>[] = [];
  private parent: string | null = null;
  private at = Date.parse("2026-11-02T09:00:00Z");
  private turn = 0;

  constructor(
    readonly sessionId: string,
    private readonly cwd: string,
    seed: number,
  ) {
    this.random = mulberry32(seed);
  }

  line(): string {
    while (this.queue.length === 0) this.fillTurn();
    const next = this.queue.shift() as Record<string, unknown>;
    if (typeof next.uuid === "string" && next.type !== "attachment") this.lastUuid = next.uuid;
    return `${JSON.stringify(next)}\n`;
  }

  lines(count: number): string {
    return Array.from({ length: count }, () => this.line()).join("");
  }

  private fillTurn(): void {
    this.turn++;
    const promptId = this.uuid();
    this.queue.push({ type: "file-history-snapshot", messageId: promptId, snapshot: { trackedFileBackups: {} } });
    this.push("user", {
      promptId,
      origin: { kind: "human" },
      permissionMode: "default",
      message: { role: "user", content: `${this.pick(PROSE)}\n${this.pick(PROSE)}` },
    });
    this.push("attachment", { attachment: { type: "todo_reminder", content: [], itemCount: 0 } });
    this.assistant([{ type: "thinking", thinking: "", signature: this.token(600) }]);
    for (let i = 2 + Math.floor(this.random() * 6); i > 0; i--) this.tool();
    this.assistant([{ type: "text", text: this.prose(3 + Math.floor(this.random() * 8)) }]);
    this.push("system", { subtype: "turn_duration", level: "info", durationMs: 41_250, messageCount: 18 });
  }

  /** A tool call and its result: Read, Edit or Bash, and a screenshot in every hundredth turn. */
  private tool(): void {
    const id = `toolu_${this.token(24)}`;
    const kind = this.random();
    const filePath = `${this.cwd}/src/module-${Math.floor(this.random() * 40)}.ts`;
    const result = (content: unknown, toolUseResult: unknown) =>
      this.push("user", {
        message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content, is_error: false }] },
        toolUseResult,
      });
    if (this.turn % 100 === 0 && kind < 0.3) {
      this.call(id, "Read", { file_path: `${this.cwd}/shot.png` });
      const source = { type: "base64", media_type: "image/png", data: this.token(200_000) };
      result([{ type: "image", source }], { type: "image", file: { type: "image/png", originalSize: 150_000 } });
    } else if (kind < 0.5) {
      this.call(id, "Read", { file_path: filePath });
      const lines = this.code(20 + Math.floor(this.random() * 100));
      const content = lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n");
      result(content, { type: "text", file: { filePath, content: lines.join("\n"), numLines: lines.length } });
    } else if (kind < 0.7) {
      const [oldString, newString] = [this.code(6).join("\n"), this.code(9).join("\n")];
      this.call(id, "Edit", { file_path: filePath, old_string: oldString, new_string: newString, replace_all: false });
      const patch = [{ oldStart: 40, oldLines: 12, newStart: 40, newLines: 15, lines: this.code(15) }];
      result(`The file ${filePath} has been updated.`, { filePath, oldString, newString, structuredPatch: patch });
    } else {
      this.call(id, "Bash", { command: "bun test src/store", description: "Run the store tests" });
      const stdout = this.code(10 + Math.floor(this.random() * 50)).join("\n");
      result(stdout, { stdout, stderr: "", interrupted: false, isImage: false });
    }
  }

  private call(id: string, name: string, input: Record<string, unknown>): void {
    this.assistant([{ type: "tool_use", id, name, input, caller: { type: "direct" } }]);
  }

  private assistant(content: unknown[]): void {
    this.push("assistant", {
      requestId: `req_${this.token(24)}`,
      message: {
        model: "claude-haiku-5-5",
        id: `msg_${this.token(24)}`,
        type: "message",
        role: "assistant",
        content,
        stop_reason: "tool_use",
        usage: { input_tokens: 4, cache_read_input_tokens: 81_204, output_tokens: 318, service_tier: "standard" },
      },
    });
  }

  private push(type: string, fields: Record<string, unknown>): void {
    const uuid = this.uuid();
    this.at += 1500;
    this.queue.push({
      parentUuid: this.parent,
      isSidechain: false,
      type,
      ...fields,
      uuid,
      timestamp: new Date(this.at).toISOString(),
      userType: "external",
      entrypoint: "cli",
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: "2.1.346",
      gitBranch: "main",
    });
    this.parent = uuid;
  }

  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }

  private prose(paragraphs: number): string {
    return Array.from({ length: paragraphs }, () => this.pick(PROSE)).join("\n\n");
  }

  private code(lines: number): string[] {
    return Array.from({ length: lines }, () => this.pick(CODE));
  }

  private token(length: number): string {
    let s = "";
    while (s.length < length) s += Math.floor(this.random() * 2 ** 32).toString(36);
    return s.slice(0, length);
  }

  private uuid(): string {
    const hex = Array.from({ length: 4 }, () =>
      Math.floor(this.random() * 2 ** 32)
        .toString(16)
        .padStart(8, "0"),
    ).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }
}

/** Session ids are fixed too: `s1a2b3c4-…` from a number. */
export function sessionId(n: number): string {
  return `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

/**
 * Write `bytes` of `session` to `path` as a session of last month: a file touched in the last hours counts as active
 * (and one of the last 30 minutes as just started elsewhere).
 */
export function writeHistory(path: string, session: SyntheticSession, bytes: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "w");
  let written = 0;
  while (written < bytes) {
    const chunk: string[] = [];
    for (let size = 0; size < 4_000_000 && written + size < bytes; ) {
      const line = session.line();
      chunk.push(line);
      size += Buffer.byteLength(line);
    }
    written += writeSync(fd, Buffer.from(chunk.join("")));
  }
  closeSync(fd);
  const then = Date.now() / 1000 - 30 * 86_400;
  utimesSync(path, then, then);
}
