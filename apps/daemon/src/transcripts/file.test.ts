import { describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { FileTail, parseTranscriptText, TranscriptFileCache } from "./file";
import { DefaultTranscriptNormalizer } from "./normalize";
import { BASIC, fixturePath, LSLUG, PARENT, SLUG } from "./test-helpers";

describe("FileTail (D24: byte offsets, partial lines)", () => {
  test("buffers a partial trailing line until its newline arrives", () => {
    const p = join(tempDir("tail-"), "a.jsonl");
    writeFileSync(p, '{"a":1}\n{"b":');
    const t = new FileTail(p);
    expect(t.read().lines).toEqual(['{"a":1}']);
    expect(t.read().lines).toEqual([]);
    appendFileSync(p, "2}\n");
    expect(t.read().lines).toEqual(['{"b":2}']);
  });

  test("a multi-byte character split across appends is decoded intact", () => {
    const p = join(tempDir("tail-"), "u.jsonl");
    const line = Buffer.from('{"t":"日本😀"}\n', "utf8");
    writeFileSync(p, line.subarray(0, 9));
    const t = new FileTail(p);
    expect(t.read().lines).toEqual([]);
    appendFileSync(p, line.subarray(9));
    expect(t.read().lines).toEqual(['{"t":"日本😀"}']);
  });

  test("starting at EOF skips history", () => {
    const p = join(tempDir("tail-"), "e.jsonl");
    writeFileSync(p, '{"old":1}\n');
    const t = new FileTail(p, readFileSync(p).length);
    appendFileSync(p, '{"new":1}\n');
    expect(t.read().lines).toEqual(['{"new":1}']);
  });

  test("truncation and rotation restart from 0", () => {
    const dir = tempDir("tail-");
    const p = join(dir, "r.jsonl");
    writeFileSync(p, '{"x":1}\n{"x":2}\n');
    const t = new FileTail(p);
    expect(t.read().lines).toHaveLength(2);
    truncateSync(p, 0);
    appendFileSync(p, '{"x":3}\n');
    const r1 = t.read();
    expect(r1.reset).toBe(true);
    expect(r1.lines).toEqual(['{"x":3}']);
    // rotation: a new file (new inode) moved into place
    const q = join(dir, "r2.jsonl");
    writeFileSync(q, '{"y":1}\n{"y":2}\n{"y":3}\n');
    renameSync(q, p);
    const r2 = t.read();
    expect(r2.reset).toBe(true);
    expect(r2.lines).toHaveLength(3);
  });

  test("missing file yields nothing", () => {
    expect(new FileTail("/no/such/file.jsonl").read()).toEqual({ lines: [], reset: false, dropped: 0 });
  });
});

describe("parseTranscriptText", () => {
  const norm = new DefaultTranscriptNormalizer();
  test("collects uuids, cwd, title (custom wins), first message uuid; skips malformed lines", () => {
    const text = readFileSync(fixturePath(SLUG, `${BASIC}.jsonl`), "utf8");
    const p = parseTranscriptText(text, "x", { sessionId: BASIC }, norm);
    expect(p.firstMessageUuid).toBe("b-u1");
    expect(p.cwd).toBe("/Users/USER/src/demo");
    expect(p.title).toBe("My basic thread");
    expect(p.uuids.has("b-att1")).toBe(true);
    expect(p.size).toBe(Buffer.byteLength(text));
  });

  test("derived-from union is unique by id+via", () => {
    const text = readFileSync(fixturePath(LSLUG, "10000000-0000-4000-8000-0000000000fc.jsonl"), "utf8");
    const p = parseTranscriptText(text, "x", { sessionId: "fc" }, norm);
    expect(p.derivedFrom).toHaveLength(3);
  });

  test("a trailing partial line is ignored", () => {
    const p = parseTranscriptText(
      '{"type":"user","uuid":"u1","message":{"content":"hi"}}\n{"type":"us',
      "x",
      { sessionId: "s" },
      norm,
    );
    expect(p.entries).toHaveLength(1);
  });

  test("cache re-reads only when the file changes", async () => {
    const dir = tempDir("cache-");
    const p = join(dir, `${PARENT}.jsonl`);
    writeFileSync(p, readFileSync(fixturePath(LSLUG, `${PARENT}.jsonl`)));
    const cache = new TranscriptFileCache(norm, 2);
    const a = await cache.read(p, { sessionId: PARENT });
    expect(await cache.read(p, { sessionId: PARENT })).toBe(a as NonNullable<typeof a>);
    appendFileSync(p, '{"type":"user","uuid":"later","parentUuid":"p-a3","message":{"content":"more"}}\n');
    const b = await cache.read(p, { sessionId: PARENT });
    expect(b).not.toBe(a as NonNullable<typeof a>);
    expect(b?.uuids.has("later")).toBe(true);
    expect(await cache.read(join(dir, "missing.jsonl"), { sessionId: "m" })).toBeUndefined();
  });
});
