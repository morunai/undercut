import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { findInLines, searchFile, UuidSearch } from "./search";

const MB = 1 << 20;
const uuid = "0a1b2c3d-1111-4222-8333-444455556666";

async function find(path: string, needle: string, from = 0) {
  const fd = openSync(path, "r");
  try {
    return await searchFile(fd, Buffer.from(needle), from);
  } finally {
    closeSync(fd);
  }
}

describe("searchFile", () => {
  test("finds a match anywhere around the end of a chunk, and the line it is in", async () => {
    const path = join(tempDir("search-"), "a");
    for (let at = MB - uuid.length - 2; at <= MB + 2; at++) {
      const bytes = Buffer.alloc(2 * MB + 100, "é");
      bytes[at - 40] = 0x0a;
      bytes[at + uuid.length + 1] = 0x0a;
      bytes.write(uuid, at);
      writeFileSync(path, bytes);
      expect(await find(path, uuid)).toMatchObject({ at, lineStart: at - 39 });
    }
  });

  test("the start of the line may be chunks before the match", async () => {
    const path = join(tempDir("search-"), "a");
    writeFileSync(path, `first\n${"x".repeat(3 * MB)}${uuid}`);
    expect(await find(path, uuid)).toMatchObject({ at: 6 + 3 * MB, lineStart: 6 });
    expect(await find(path, "first")).toMatchObject({ at: 0, lineStart: 0 });
    expect(await find(path, "nowhere")).toEqual({ lineStart: 6, searched: 6 + 3 * MB + uuid.length });
    writeFileSync(path, "");
    expect(await find(path, uuid)).toEqual({ lineStart: 0, searched: 0 });
  });
});

describe("findInLines", () => {
  test("goes on after a line that is not accepted; the last line needs no newline", async () => {
    const path = join(tempDir("search-"), "a");
    writeFileSync(path, `1 key\n${"y".repeat(MB)}\n2 key key\n3 key`);
    const seen: string[] = [];
    const accept = (want: string) => (line: string) => {
      seen.push(line.slice(0, 9));
      return line.startsWith(want) ? line : undefined;
    };
    expect(await findInLines(path, "key", accept("3"))).toBe("3 key");
    expect(seen).toEqual(["1 key", "2 key key", "3 key"]);
    expect(await findInLines(path, "key", accept("4"))).toBeUndefined();
  });
});

describe("UuidSearch", () => {
  /** Bytes read are not visible from here: a hidden match shows what was not searched again. */
  const hide = (path: string, at: number) => {
    const fd = openSync(path, "r+");
    writeSync(fd, uuid, at);
    closeSync(fd);
  };

  test("a file without the uuid is searched again only where it grew, in the next run too", async () => {
    const dir = tempDir("search-");
    const path = join(dir, "a.jsonl");
    const state = join(dir, "searched.json");
    writeFileSync(path, "x".repeat(2 * MB));
    const search = new UuidSearch(state);
    expect(await search.includes(path, uuid)).toBe(false);
    expect(existsSync(state)).toBe(false); // saved a little later
    await search.flush();
    expect(statSync(state).mode & 0o777).toBe(0o600);
    hide(path, 1000);
    expect(await search.includes(path, uuid)).toBe(false);
    expect(await search.includes(path, `${uuid.slice(0, -1)}7`)).toBe(false); // another uuid: the whole file
    expect(await new UuidSearch(state).includes(path, uuid)).toBe(false);
    expect(await new UuidSearch().includes(path, uuid)).toBe(true);
    // The match begins before the end of the last search.
    const next = join(dir, "b.jsonl");
    writeFileSync(next, "x".repeat(2 * MB) + uuid.slice(0, 20));
    expect(await search.includes(next, uuid)).toBe(false);
    appendFileSync(next, uuid.slice(20));
    expect(await search.includes(next, uuid)).toBe(true);
  });

  test("a replaced or shorter file is searched from its start; a missing one and a damaged state file are no error", async () => {
    const dir = tempDir("search-");
    const path = join(dir, "a.jsonl");
    const state = join(dir, "searched.json");
    writeFileSync(state, '{"broken');
    const search = new UuidSearch(state);
    writeFileSync(path, "x".repeat(3 * MB));
    expect(await search.includes(path, uuid)).toBe(false);
    writeFileSync(path, uuid + "x".repeat(2 * MB)); // same inode
    expect(await search.includes(path, uuid)).toBe(true);
    writeFileSync(path, "x".repeat(3 * MB));
    expect(await search.includes(path, uuid)).toBe(false);
    writeFileSync(`${path}.new`, uuid + "x".repeat(4 * MB));
    renameSync(`${path}.new`, path);
    expect(await search.includes(path, uuid)).toBe(true);
    expect(await search.includes(join(dir, "none"), uuid)).toBe(false);
  });
});
