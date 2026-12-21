/** The incremental parse against a parse from scratch, and its pages against the plain walk they replace. */
import { describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, renameSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TranscriptMessage } from "@ccx/protocol";
import type { LineContext } from "../interfaces";
import { tempDir } from "../testing";
import { TranscriptFileCache } from "./cache";
import { DefaultTranscriptNormalizer, type NormalizedLineEx, normalizeRaw } from "./normalize";
import { encodeCursor, pageEntries, pageMessages } from "./page";
import { type ParsedTranscript, parseTranscriptText } from "./parsed";
import { AGENTS, ASLUG, BASIC, COMPACT, FC, fixturePath, LSLUG, SLUG } from "./test-helpers";

const norm = new DefaultTranscriptNormalizer();
const ctx: LineContext = { sessionId: "s" };

/** Seeded, so a failure names a case that can be run again. */
function randomOf(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(from: readonly T[]): T => from[int(from.length)] as T };
}
type Random = ReturnType<typeof randomOf>;

/**
 * One line of an untidy transcript: mostly a chain, with rewinds, side branches, parents that are missing or come
 * later, uuids written twice, compactions with their summaries, lines without a uuid, and lines that are no JSON.
 */
function line(r: Random, uuids: string[]): string {
  const n = uuids.length;
  const kind = r.next();
  if (kind < 0.05) return r.pick(["", "{broken", "  ", "null", '"text"', "[1]"]);
  if (kind < 0.1) return JSON.stringify({ type: "ai-title", aiTitle: `ai ${r.int(9)}` });
  if (kind < 0.13) return JSON.stringify({ type: "custom-title", customTitle: `Tên ${r.int(9)}` });
  if (kind < 0.17)
    return JSON.stringify({
      type: "derived-from",
      sessions: [{ id: `p${r.int(3)}`, via: r.pick(["fork", "compact"]) }],
    });
  const uuid = n > 0 && r.next() < 0.03 ? r.pick(uuids) : `u${n}`;
  const step = r.next();
  const parentUuid =
    step < 0.8
      ? (uuids.at(-1) ?? null)
      : step < 0.88 && n > 0
        ? r.pick(uuids)
        : step < 0.92
          ? `u${n + 1 + r.int(5)}`
          : step < 0.95
            ? "nowhere"
            : null;
  uuids.push(uuid);
  const base = { uuid, parentUuid, timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(), cwd: "/w" };
  const what = r.next();
  if (what < 0.3) return JSON.stringify({ ...base, type: "user", message: { content: `xin chào 日本 😀 ${n}` } });
  if (what < 0.35) return JSON.stringify({ ...base, type: "attachment", attachment: { type: "todo_reminder" } });
  if (what < 0.4) {
    const logicalParentUuid = n > 0 ? r.pick(uuids) : undefined;
    return JSON.stringify({
      ...base,
      parentUuid: null,
      logicalParentUuid,
      type: "system",
      subtype: "compact_boundary",
    });
  }
  if (what < 0.45)
    return JSON.stringify({ ...base, type: "user", isCompactSummary: true, message: { content: `Tóm tắt ${n}` } });
  if (what < 0.6) {
    const content = [{ type: "tool_result", tool_use_id: `t${n}`, content: "é".repeat(r.int(400)) }];
    return JSON.stringify({ ...base, type: "user", message: { content }, toolUseResult: { status: "completed" } });
  }
  if (what < 0.65) {
    const result = "<task-notification><task-id>b1</task-id><status>completed</status></task-notification>";
    return JSON.stringify({
      ...base,
      type: "user",
      origin: { kind: "task-notification" },
      message: { content: result },
    });
  }
  const content = [
    { type: "thinking", thinking: "" },
    { type: "text", text: `trả lời ${n}` },
    { type: "tool_use", id: `t${n}`, name: "Bash", input: { command: "ls" } },
  ].slice(r.int(3));
  return JSON.stringify({ ...base, type: "assistant", message: { id: `m${n}`, content } });
}

function transcript(r: Random, lines: number, uuids: string[] = []): Buffer {
  return Buffer.from(Array.from({ length: lines }, () => `${line(r, uuids)}\n`).join(""));
}

/** Everything the parse says, without what is only kept in memory. */
function facts(p: ParsedTranscript | undefined) {
  if (!p) return undefined;
  const entries = p.entries.map(({ messages: _m, place: _p, ...e }) => e);
  const at = (e: { index: number } | undefined) => e?.index;
  return { ...p, path: "", entries, byUuid: [...p.byUuid].map(([k, e]) => [k, at(e)]) };
}

/** Pages as they were before there was an index: every line normalized, the branch walked from the leaf. */
class PlainTranscript {
  private readonly lines: { index: number; line: NormalizedLineEx }[] = [];
  private readonly byUuid = new Map<string, { index: number; line: NormalizedLineEx }>();
  private readonly summaries = new Map<string, NonNullable<NormalizedLineEx["compactSummary"]>>();

  constructor(text: string, c: LineContext) {
    for (const raw of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
      const n = normalizeRaw(norm, raw, c);
      if (!n) continue;
      const e = { index: this.lines.length, line: n.line };
      this.lines.push(e);
      const uuid = n.line.chain?.uuid;
      if (uuid && !this.byUuid.has(uuid)) this.byUuid.set(uuid, e);
      const s = n.line.compactSummary;
      if (s?.boundaryUuid) this.summaries.set(s.boundaryUuid, s);
    }
  }

  /** undefined: the cursor is not on the branch. */
  page(limit: number, before?: string): { messages: TranscriptMessage[]; next?: string } | undefined {
    const chain: { uuid: string; messages: TranscriptMessage[] }[] = [];
    const visited = new Set<string>();
    let cur = this.lines.findLast((e) => e.line.chain);
    while (cur?.line.chain && !visited.has(cur.line.chain.uuid)) {
      const { uuid, parentUuid, logicalParentUuid } = cur.line.chain;
      visited.add(uuid);
      if (cur.line.messages.length > 0) {
        const s = this.summaries.get(uuid);
        const fold = (m: TranscriptMessage) =>
          m.kind === "compact_boundary" && s
            ? { ...m, summary: s.text, ...(s.truncated ? { truncated: true as const } : {}) }
            : m;
        chain.unshift({ uuid, messages: cur.line.messages.map(fold) });
      }
      const parent = parentUuid ?? logicalParentUuid;
      if (!parent) break;
      const at = cur.index;
      cur =
        this.byUuid.get(parent) ??
        this.lines.findLast((e) => e.index < at && e.line.chain && !visited.has(e.line.chain.uuid));
    }
    const end = before === undefined ? chain.length : chain.findIndex((e) => e.uuid === before);
    if (end < 0) return undefined;
    let start = end;
    for (let count = 0; start > 0 && count < limit; ) count += chain[--start]?.messages.length ?? 0;
    const out: { messages: TranscriptMessage[]; next?: string } = {
      messages: chain.slice(start, end).flatMap((e) => e.messages),
    };
    if (start > 0) out.next = chain[start]?.uuid as string;
    return out;
  }
}

/** Every page from the newest to the oldest, from the cache and from the plain walk. */
async function comparePages(cache: TranscriptFileCache, path: string, c: LineContext, limit: number): Promise<void> {
  const plain = new PlainTranscript(readFileSync(path, "utf8"), c);
  let cursor: string | undefined;
  do {
    const parsed = (await cache.read(path, c)) as ParsedTranscript;
    const page = pageEntries(parsed, cursor === undefined ? { limit } : { limit, cursor: encodeCursor(cursor) });
    const messages = await cache.messages(parsed, page.entries);
    expect(messages).toBeDefined();
    const want = plain.page(limit, cursor);
    expect(pageMessages(parsed, page.entries, messages as TranscriptMessage[][])).toEqual(
      want?.messages as TranscriptMessage[],
    );
    expect(page.nextCursor).toBe(want?.next === undefined ? undefined : encodeCursor(want.next));
    cursor = want?.next;
  } while (cursor !== undefined);
}

const scratch = (path: string, c: LineContext = ctx) => parseTranscriptText(readFileSync(path, "utf8"), path, c, norm);

describe("incremental parse = parse from scratch", () => {
  test("after every append, wherever the bytes were cut", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const r = randomOf(seed);
      const path = join(tempDir("inc-"), "s.jsonl");
      const bytes = transcript(r, 10 + r.int(90));
      writeFileSync(path, "");
      const cache = new TranscriptFileCache(norm);
      for (let at = 0; at < bytes.length; ) {
        // One byte, a few (inside a character or a line), or many lines at once.
        const size = r.pick([1, 1 + r.int(5), 1 + r.int(300), 1 + r.int(8000)]);
        appendFileSync(path, bytes.subarray(at, at + size));
        at += size;
        if (r.next() < 0.3) continue; // several appends before the next read
        expect([seed, at, facts(await cache.read(path, ctx))]).toEqual([seed, at, facts(scratch(path))]);
        await comparePages(cache, path, ctx, r.pick([1 + r.int(12), 500]));
      }
    }
  }, 60_000);

  test("every cut of a line with multi-byte characters", async () => {
    const first = `${JSON.stringify({ type: "user", uuid: "a", message: { content: "x" } })}\n`;
    const second = Buffer.from(
      `${JSON.stringify({ type: "user", uuid: "b", parentUuid: "a", message: { content: "日本 😀 ế" } })}\n`,
    );
    const path = join(tempDir("inc-"), "s.jsonl");
    for (let cut = 0; cut <= second.length; cut++) {
      writeFileSync(path, first);
      const cache = new TranscriptFileCache(norm);
      await cache.read(path, ctx);
      appendFileSync(path, second.subarray(0, cut));
      expect(facts(await cache.read(path, ctx))).toEqual(facts(scratch(path)));
      appendFileSync(path, second.subarray(cut));
      expect(facts(await cache.read(path, ctx))).toEqual(facts(scratch(path)));
      await comparePages(cache, path, ctx, 200);
    }
  });

  test("through truncation, replacement, removed lines and rewrites in place", async () => {
    for (let seed = 100; seed < 130; seed++) {
      const r = randomOf(seed);
      const path = join(tempDir("inc-"), "s.jsonl");
      const uuids: string[] = [];
      let content = transcript(r, 40, uuids);
      writeFileSync(path, content);
      const cache = new TranscriptFileCache(norm);
      for (let i = 0; i < 12; i++) {
        await cache.read(path, ctx);
        const lines = content.toString("utf8").split("\n");
        const how = r.int(6);
        if (how === 0) {
          let end = r.int(content.length);
          while (((content[end] as number) & 0xc0) === 0x80) end--; // offsets of a broken character differ in the text
          content = content.subarray(0, end);
          truncateSync(path, content.length);
        } else if (how === 1) {
          content = transcript(r, 30 + r.int(40));
          writeFileSync(`${path}.new`, content);
          renameSync(`${path}.new`, path);
        } else if (how === 2) {
          // Claude Code drops a message this way: the same file, a line less, then more lines.
          lines.splice(r.int(lines.length), 1);
          content = Buffer.concat([Buffer.from(lines.join("\n")), transcript(r, 1 + r.int(20), uuids)]);
          writeFileSync(path, content);
        } else if (how === 3) {
          // Same length, other text.
          content = Buffer.from(content.toString("utf8").replace("trả lời", "tra loi!!"));
          const mtime = statSync(path).mtimeMs;
          writeFileSync(path, content);
          utimesSync(path, new Date(), new Date(mtime + 5000));
        } else {
          const more = transcript(r, 1 + r.int(10), uuids);
          content = Buffer.concat([content, more]);
          appendFileSync(path, more);
        }
        expect([seed, i, how, facts(await cache.read(path, ctx))]).toEqual([seed, i, how, facts(scratch(path))]);
        await comparePages(cache, path, ctx, r.pick([1 + r.int(12), 500]));
      }
    }
  }, 60_000);

  test("fixtures: rewind, compaction, forks, subagents; read in halves", async () => {
    const agent = "adddddddddddddd01";
    const files: [string, LineContext][] = [
      [fixturePath(SLUG, `${BASIC}.jsonl`), { sessionId: BASIC }],
      [fixturePath(SLUG, `${COMPACT}.jsonl`), { sessionId: COMPACT }],
      [fixturePath(LSLUG, `${FC}.jsonl`), { sessionId: FC }],
      [fixturePath(ASLUG, AGENTS, "subagents", `agent-${agent}.jsonl`), { sessionId: AGENTS, agentId: agent }],
    ];
    for (const [source, c] of files) {
      const bytes = readFileSync(source);
      const path = join(tempDir("inc-"), "s.jsonl");
      const cache = new TranscriptFileCache(norm);
      writeFileSync(path, bytes.subarray(0, bytes.length / 2));
      await cache.read(path, c);
      appendFileSync(path, bytes.subarray(bytes.length / 2));
      expect(facts(await cache.read(path, c))).toEqual(facts(scratch(path, c)));
      for (const limit of [1, 3, 200]) await comparePages(cache, path, c, limit);
    }
  });
});

describe("large files", () => {
  const large = (path: string, lines: number) => {
    const r = randomOf(7);
    const text = "é".repeat(2000);
    let parent: string | null = null;
    const out: string[] = [];
    for (let i = 0; i < lines; i++) {
      const uuid = `l${i}`;
      out.push(JSON.stringify({ type: "user", uuid, parentUuid: parent, message: { content: `${i} ${text}` } }));
      parent = uuid;
    }
    // One line longer than any read.
    out.splice(r.int(lines), 0, JSON.stringify({ type: "api-request-blob", blob: "ế".repeat(700_000) }));
    writeFileSync(path, `${out.join("\n")}\n`);
  };

  test("the event loop runs while one is parsed, and old messages are read again from the file", async () => {
    const path = join(tempDir("inc-"), "s.jsonl");
    large(path, 3000); // 12 MB
    const cache = new TranscriptFileCache(norm);
    let turns = 0;
    let parsing = true;
    const count = () => {
      turns++;
      if (parsing) setImmediate(count);
    };
    setImmediate(count);
    const parsed = (await cache.read(path, ctx)) as ParsedTranscript;
    parsing = false;
    expect(turns).toBeGreaterThan(10);
    expect(facts(parsed)).toEqual(facts(scratch(path)));
    const held = () => parsed.entries.filter((e) => e.messages).length;
    expect(held()).toBeGreaterThan(200); // the first page needs no read
    expect(held()).toBeLessThan(1000);
    await comparePages(cache, path, ctx, 200);
    expect(held()).toBeLessThan(1000);
  });

  test("after a line of many megabytes the event loop still runs every few lines", async () => {
    const path = join(tempDir("inc-"), "s.jsonl");
    large(path, 3000); // 4 KB each
    const blob = JSON.stringify({ type: "api-request-blob", blob: "a".repeat(9 << 20) });
    writeFileSync(path, `${blob}\n${readFileSync(path, "utf8")}`);
    let sinceTurn = 0;
    let most = 0;
    const cache = new TranscriptFileCache({
      normalizeLine: (l: unknown, c: LineContext) => {
        most = Math.max(most, ++sinceTurn);
        return norm.normalizeLine(l, c);
      },
    });
    let parsing = true;
    const turn = () => {
      sinceTurn = 0;
      if (parsing) setImmediate(turn);
    };
    setImmediate(turn);
    const parsed = await cache.read(path, ctx);
    parsing = false;
    expect(most).toBeGreaterThan(0);
    // One read is about 130 lines.
    expect(most).toBeLessThan(500);
    expect(facts(parsed)).toEqual(facts(scratch(path)));
  });

  test("readers at the same time share one parse; one that comes after an append sees it", async () => {
    const path = join(tempDir("inc-"), "s.jsonl");
    large(path, 2000);
    let normalized = 0;
    const counting = {
      normalizeLine: (l: unknown, c: LineContext) => {
        normalized++;
        return norm.normalizeLine(l, c);
      },
    };
    const cache = new TranscriptFileCache(counting);
    const both = Promise.all([cache.read(path, ctx), cache.read(path, ctx)]);
    await new Promise((ok) => setImmediate(ok));
    const [a, b] = await both;
    expect(b).toBe(a as ParsedTranscript);
    expect(normalized).toBe(2001);
    // Appended while a read is under way.
    const again = new TranscriptFileCache(norm);
    const first = again.read(path, ctx);
    appendFileSync(path, `${JSON.stringify({ type: "user", uuid: "late", message: { content: "x" } })}\n`);
    const second = again.read(path, ctx);
    await first;
    expect((await second)?.uuids.has("late")).toBe(true);
    expect(facts(await again.read(path, ctx))).toEqual(facts(scratch(path)));
  });

  test("the cache is bounded by its estimated memory; the last file always stays", async () => {
    const dir = tempDir("inc-");
    const cache = new TranscriptFileCache(norm, { bytes: 8 << 20 });
    const read = async (n: number) => (await cache.read(join(dir, `${n}.jsonl`), ctx)) as ParsedTranscript;
    for (let n = 0; n < 4; n++) large(join(dir, `${n}.jsonl`), 1500);
    const parsed = [await read(0), await read(1), await read(2), await read(3)];
    expect(await read(3)).toBe(parsed[3] as ParsedTranscript);
    expect(await read(0)).not.toBe(parsed[0] as ParsedTranscript);
    const tiny = new TranscriptFileCache(norm, { bytes: 1 });
    const only = await tiny.read(join(dir, "1.jsonl"), ctx);
    expect(await tiny.read(join(dir, "1.jsonl"), ctx)).toBe(only as ParsedTranscript);
  });
});

describe("messages() of a file that is no longer the one parsed", () => {
  test("says so instead of returning other lines", async () => {
    const path = join(tempDir("inc-"), "s.jsonl");
    const text = (tag: string) =>
      Array.from({ length: 20 }, (_, i) =>
        JSON.stringify({ type: "user", uuid: `${tag}${i}`, message: { content: "x" } }),
      ).join("\n");
    writeFileSync(path, `${text("a")}\n`);
    const cache = new TranscriptFileCache(norm);
    const parsed = (await cache.read(path, ctx)) as ParsedTranscript;
    for (const e of parsed.entries) e.messages = undefined;
    writeFileSync(path, `${text("b")}\n`);
    expect(await cache.messages(parsed, parsed.entries.slice(3, 6))).toBeUndefined();
    truncateSync(path, 0);
    expect(await cache.messages(parsed, parsed.entries.slice(3, 6))).toBeUndefined();
  });
});
