import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DirListResponse, FS_PARAMS, ROUTES, UPLOAD_PARAMS, type UploadResponse } from "@ccx/protocol";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import { FakeThreadService } from "../server/fake";
import { createFetchHandler } from "../server/http";
import { readJson } from "../server/validate";
import { RemoteFiles, resolveClientPath, safeUploadName } from "./service";

const TOKEN = "t".repeat(43);
let root: string;
let home: string;
let uploads: string;
let now = 1_800_000_000_000;
let files: RemoteFiles;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ccx-files-"));
  home = join(root, "home");
  uploads = join(root, "ccx", "uploads");
  mkdirSync(join(home, "code", "acme-api", "docs"), { recursive: true });
  mkdirSync(join(home, "code", "acme-web"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });
  writeFileSync(join(home, "code", "acme-api", "README.md"), "# acme-api\n");
  writeFileSync(join(home, "code", "acme-api", "docs", "PLAN.md"), "# Plan\n");
  writeFileSync(join(home, "code", "a10.txt"), "10");
  writeFileSync(join(home, "code", "a9.txt"), "9");
  symlinkSync(join(home, "code", "acme-web"), join(home, "code", "web-link"));
  symlinkSync(join(home, "code", "gone"), join(home, "code", "broken-link"));
  files = new RemoteFiles({
    home,
    uploadsDir: uploads,
    clock: { now: () => now },
    maxUploadBytes: 1000,
    maxFileBytes: 100,
    maxDownloadBytes: 3_000_000,
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof CcxError ? err.code : String(err);
  }
  return "ok";
};

function stream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      c.close();
    },
  });
}

describe("paths", () => {
  test("absolute or ~, normalized; relative and NUL refused", () => {
    expect(resolveClientPath("~", "/Users/me")).toBe("/Users/me");
    expect(resolveClientPath("~/code/../code/x/", "/Users/me")).toBe("/Users/me/code/x");
    expect(resolveClientPath("/a//b/./c", "/h")).toBe("/a/b/c");
    expect(resolveClientPath("/", "/h")).toBe("/");
    for (const bad of [null, "", "code/x", "~other/x", "/a\0b"]) {
      expect(() => resolveClientPath(bad, "/h")).toThrow(CcxError);
    }
  });

  test("upload names: last component, no control characters, no leading dot", () => {
    expect(safeUploadName("shot 1.png")).toBe("shot 1.png");
    expect(safeUploadName("../../etc/passwd")).toBe("passwd");
    expect(safeUploadName("C:\\x\\y.txt")).toBe("y.txt");
    expect(safeUploadName(".env")).toBe("env");
    expect(safeUploadName("a\u0000b\nc")).toBe("abc");
    expect(safeUploadName("")).toBe("file");
    expect(safeUploadName(null)).toBe("file");
    expect(Buffer.byteLength(safeUploadName("é".repeat(300)))).toBeLessThanOrEqual(200);
  });
});

describe("list / stat / file", () => {
  test("folders first, natural order; links followed, broken ones left out; dot files on request", async () => {
    const res = await files.list("~/code", false);
    expect(res.path).toBe(join(home, "code"));
    expect(res.parent).toBe(home);
    expect(res.home).toBe(home);
    expect(res.truncated).toBe(false);
    expect(res.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "dir:acme-api",
      "dir:acme-web",
      "dir:web-link",
      "file:a9.txt",
      "file:a10.txt",
    ]);
    expect(res.entries.find((e) => e.name === "a10.txt")?.size).toBe(2);
    expect((await files.list("~", false)).entries.map((e) => e.name)).toEqual(["code"]);
    const hidden = await files.list("~", true);
    expect(hidden.entries.find((e) => e.name === ".config")).toMatchObject({ kind: "dir", hidden: true });
    expect((await files.list("/", false)).parent).toBeUndefined();
  });

  test("truncated past the limit", async () => {
    const small = new RemoteFiles({ home, uploadsDir: uploads, listMax: 2 });
    const res = await small.list("~/code", false);
    expect(res.entries.length).toBe(2);
    expect(res.truncated).toBe(true);
  });

  test("errors: missing, not a folder, relative", async () => {
    expect(await code(files.list("~/nope", false))).toBe("not_found");
    expect(await code(files.list("~/code/a9.txt", false))).toBe("bad_request");
    expect(await code(files.list("code", false))).toBe("bad_request");
  });

  test("stat", async () => {
    expect(await files.stat("~/code/acme-api/docs/PLAN.md")).toMatchObject({ kind: "file", size: 7 });
    expect(await files.stat("~/code/web-link")).toMatchObject({ kind: "dir", size: 0 });
    expect(await code(files.stat("~/code/acme-api/GONE.md"))).toBe("not_found");
  });

  test("file: bytes with an ETag, 304 when unchanged, a new tag after a change, 413 past the limit", async () => {
    const path = join(home, "code", "acme-api", "README.md");
    const first = await files.file(path, null);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("# acme-api\n");
    const etag = first.headers.get("etag") as string;
    expect(etag).toMatch(/^"[0-9a-f]{24}"$/);
    expect((await files.file(path, etag)).status).toBe(304);
    expect((await files.file(path, `"other", ${etag}`)).status).toBe(304);
    writeFileSync(path, "# acme-api, longer\n");
    const second = await files.file(path, etag);
    expect(second.status).toBe(200);
    expect(second.headers.get("etag")).not.toBe(etag);
    writeFileSync(join(home, "big.md"), "x".repeat(101));
    expect(await code(files.file("~/big.md", null))).toBe("payload_too_large");
    expect(await code(files.file("~/code", null))).toBe("bad_request");
    Bun.spawnSync(["mkfifo", join(home, "pipe")]);
    expect(await code(files.file("~/pipe", null))).toBe("bad_request");
  });

  test("download: a large file arrives whole over a real connection, with its size known first", async () => {
    const bytes = new Uint8Array(2_500_000).map((_, i) => i % 251);
    writeFileSync(join(home, "clip.mp4"), bytes);
    expect(await code(files.file("~/clip.mp4", null))).toBe("payload_too_large");
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => files.file("~/clip.mp4", null, true) });
    try {
      const res = await fetch(server.url);
      expect(res.headers.get("content-length")).toBe(String(bytes.length));
      expect(Buffer.compare(new Uint8Array(await res.arrayBuffer()), bytes)).toBe(0);
    } finally {
      await server.stop(true);
    }
    writeFileSync(join(home, "film.mp4"), new Uint8Array(3_000_001));
    expect(await code(files.file("~/film.mp4", null, true))).toBe("payload_too_large");
    expect(await code(files.file("~/gone.mp4", null, true))).toBe("not_found");
    expect(await code(files.file("~/pipe", null, true))).toBe("bad_request");
  });
});

describe("uploads", () => {
  test("saved under the thread's folder with its own name", async () => {
    const bytes = new TextEncoder().encode("png-bytes");
    const res = await files.upload("shot.png", "thr_1", stream([bytes.slice(0, 3), bytes.slice(3)]), bytes.length);
    expect(res.name).toBe("shot.png");
    expect(res.size).toBe(9);
    expect(res.path.startsWith(join(uploads, "thr_1", `${now}-`))).toBe(true);
    expect(res.path.endsWith("/shot.png")).toBe(true);
    expect(await Bun.file(res.path).text()).toBe("png-bytes");
    const again = await files.upload("shot.png", "thr_1", stream([bytes]), null);
    expect(again.path).not.toBe(res.path);
    const loose = await files.upload("../x.txt", null, stream([bytes]), null);
    expect(loose.path.startsWith(join(uploads, "drops"))).toBe(true);
    expect(loose.name).toBe("x.txt");
  });

  test("too large: refused up front, or stopped and removed while streaming", async () => {
    expect(await code(files.upload("a", "thr_big", stream([]), 1001))).toBe("payload_too_large");
    const chunk = new Uint8Array(600);
    expect(await code(files.upload("a", "thr_big", stream([chunk, chunk]), null))).toBe("payload_too_large");
    const left = readdirSync(join(uploads, "thr_big"));
    expect(left).toEqual([]);
    expect(await code(files.upload("a", "../etc", stream([]), 0))).toBe("bad_request");
  });

  test("sweep removes uploads older than a week", async () => {
    const before = now;
    const old = await files.upload("old.txt", "thr_sweep", stream([new Uint8Array(1)]), 1);
    now = before + 8 * 24 * 60 * 60 * 1000;
    const fresh = await files.upload("new.txt", "thr_sweep", stream([new Uint8Array(1)]), 1);
    utimesSync(old.path, new Date(), new Date());
    const removed = await files.sweep();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await Bun.file(old.path).exists()).toBe(false);
    expect(await Bun.file(fresh.path).exists()).toBe(true);
  });
});

describe("hardening", () => {
  test("a chunked JSON body over the cap is refused without reading it all", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        if (pulled > 1000) return c.close();
        c.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const req = new Request("http://127.0.0.1/x", { method: "POST", body, duplex: "half" } as RequestInit);
    expect(await code(readJson(req, 256 * 1024))).toBe("bad_request");
    expect(pulled).toBeLessThan(20);
  });

  test("sweep touches only its own upload folders, in real folders", async () => {
    const own = join(root, "sweep-own");
    const outside = join(root, "sweep-outside");
    mkdirSync(join(own, "uploads", "thr_x", "2024-notes"), { recursive: true });
    mkdirSync(join(own, "uploads", "thr_x", "0000000000001-0123abcd"), { recursive: true });
    mkdirSync(join(outside, "1000000000000-0123abcd"), { recursive: true });
    symlinkSync(outside, join(own, "uploads", "linked"));
    const sweeper = new RemoteFiles({ home, uploadsDir: join(own, "uploads"), clock: { now: () => now } });
    expect(await sweeper.sweep()).toBe(1);
    expect(readdirSync(join(own, "uploads", "thr_x"))).toEqual(["2024-notes"]);
    expect(readdirSync(outside)).toEqual(["1000000000000-0123abcd"]);
  });
});

describe("routes", () => {
  type Handler = ReturnType<typeof createFetchHandler>;
  const server = { upgrade: () => true, timeout: () => {} } as unknown as Parameters<Handler>[1];
  const make = (withFiles: boolean): Handler =>
    createFetchHandler({
      token: TOKEN,
      threads: new FakeThreadService(new InMemoryEventBus()),
      health: { version: "9.9.9", startedAt: 0 },
      ...(withFiles ? { files } : {}),
    });
  const AUTH = { authorization: `Bearer ${TOKEN}`, host: "127.0.0.1:47800" };
  const call = async (withFiles: boolean, method: string, path: string, init: RequestInit = {}) => {
    // Built per call: `files` is made in beforeAll, after describe bodies run.
    const res = await make(withFiles)(
      new Request(`http://127.0.0.1:47800${path}`, {
        method,
        ...init,
        headers: { ...AUTH, ...(init.headers as Record<string, string> | undefined) },
      }),
      server,
    );
    if (!res) throw new Error("no response");
    return res;
  };
  const handler = true;
  const bare = false;

  test("list, stat, file and upload over HTTP", async () => {
    const q = (p: string) => `?${FS_PARAMS.path}=${encodeURIComponent(p)}`;
    const list = await call(handler, "GET", `${ROUTES.fsList.path}${q("~/code")}`);
    expect(list.status).toBe(200);
    expect(((await list.json()) as DirListResponse).entries[0]?.name).toBe("acme-api");
    expect((await call(handler, "GET", `${ROUTES.fsStat.path}${q("~/code/nope")}`)).status).toBe(404);
    const file = await call(handler, "GET", `${ROUTES.fsFile.path}${q("~/code/acme-api/docs/PLAN.md")}`);
    expect(await file.text()).toBe("# Plan\n");
    const etag = file.headers.get("etag") as string;
    const cached = await call(handler, "GET", `${ROUTES.fsFile.path}${q("~/code/acme-api/docs/PLAN.md")}`, {
      headers: { "if-none-match": etag },
    });
    expect(cached.status).toBe(304);
    writeFileSync(join(home, "large.mov"), new Uint8Array(200));
    expect((await call(handler, "GET", `${ROUTES.fsFile.path}${q("~/large.mov")}`)).status).toBe(413);
    const film = await call(handler, "GET", `${ROUTES.fsFile.path}${q("~/large.mov")}&${FS_PARAMS.download}=1`);
    expect((await film.arrayBuffer()).byteLength).toBe(200);
    const up = await call(
      handler,
      "POST",
      `${ROUTES.upload.path}?${UPLOAD_PARAMS.name}=note.txt&${UPLOAD_PARAMS.threadId}=thr_http`,
      { body: "hello", headers: { "content-type": "application/octet-stream" } },
    );
    expect(up.status).toBe(201);
    const saved = (await up.json()) as UploadResponse;
    expect(await Bun.file(saved.path).text()).toBe("hello");
  });

  test("an upload may pause longer than Bun's 10 seconds", async () => {
    const limits: number[] = [];
    const timed = { ...server, timeout: (_req: Request, seconds: number) => limits.push(seconds) } as never;
    const req = new Request(`http://127.0.0.1:47800${ROUTES.upload.path}?${UPLOAD_PARAMS.name}=a.txt`, {
      method: "POST",
      body: "x",
      headers: AUTH,
    });
    expect((await make(true)(req, timed))?.status).toBe(201);
    expect(limits.at(-1)).toBe(120);
  });

  test("authentication first; absent service → 501", async () => {
    const res = await make(true)(new Request(`http://127.0.0.1:47800${ROUTES.fsList.path}?path=~`), server);
    expect(res?.status).toBe(401);
    expect((await call(bare, "GET", `${ROUTES.fsList.path}?path=~`)).status).toBe(501);
  });
});
