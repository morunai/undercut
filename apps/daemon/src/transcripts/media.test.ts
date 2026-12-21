import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageRefs, parseMediaQuery, readMedia, walkImages } from "./media";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const img = (data = PNG_1PX, media_type = "image/png") => ({
  type: "image",
  source: { type: "base64", media_type, data },
});

describe("walkImages / imageRefs", () => {
  test("counts top-level and tool_result images in document order", () => {
    const toolResult = { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x" }, img("BBBB")] };
    const content = [img("AAAA"), { type: "text", text: "hi" }, toolResult, img("CCCC", "image/jpeg")];
    expect(walkImages(content).map((x) => [x.image.index, x.image.data])).toEqual([
      [0, "AAAA"],
      [1, "BBBB"],
      [2, "CCCC"],
    ]);
    const refs = imageRefs(content);
    expect(refs.topLevel).toEqual([
      { index: 0, mediaType: "image/png" },
      { index: 2, mediaType: "image/jpeg" },
    ]);
    expect(refs.byBlock.get(toolResult)).toEqual([{ index: 1, mediaType: "image/png" }]);
  });

  test("ignores url images and junk", () => {
    expect(walkImages([{ type: "image", source: { type: "url", url: "http://x" } }, null, "s"])).toEqual([]);
    expect(walkImages("plain text")).toEqual([]);
  });
});

describe("parseMediaQuery", () => {
  test("validates uuid, index and source", () => {
    const ok = parseMediaQuery("thr_1", new URLSearchParams("uuid=0123abcd-ef&index=2&source=file&agentId=a1"));
    expect(ok).toEqual({
      transcript: { threadId: "thr_1", agentId: "a1" },
      uuid: "0123abcd-ef",
      index: 2,
      source: "file",
    });
    expect(() => parseMediaQuery("t", new URLSearchParams("index=0"))).toThrow();
    expect(() => parseMediaQuery("t", new URLSearchParams("uuid=../../etc&index=0"))).toThrow();
    expect(() => parseMediaQuery("t", new URLSearchParams("uuid=0123abcdef&index=-1"))).toThrow();
    expect(() => parseMediaQuery("t", new URLSearchParams("uuid=0123abcdef&source=disk"))).toThrow();
  });
});

describe("readMedia", () => {
  const dir = mkdtempSync(join(tmpdir(), "ccx-media-"));
  const shot = join(dir, "shot.png");
  writeFileSync(shot, Buffer.from(PNG_1PX, "base64"));
  const secret = join(dir, "id_rsa");
  writeFileSync(secret, "PRIVATE");
  const transcript = join(dir, "s.jsonl");
  const lines = [
    { uuid: "aaaaaaaa-1", type: "user", message: { role: "user", content: [{ type: "text", text: "look" }, img()] } },
    {
      uuid: "bbbbbbbb-2",
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu", name: "SendUserFile", input: { files: [shot, secret] } }],
      },
    },
  ];
  writeFileSync(transcript, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"partial":`);

  test("serves an image block", async () => {
    const r = await readMedia(transcript, {
      transcript: { threadId: "t" },
      uuid: "aaaaaaaa-1",
      index: 0,
      source: "block",
    });
    expect(r.contentType).toBe("image/png");
    expect(Buffer.from(r.body).toString("base64")).toBe(PNG_1PX);
  });

  test("serves an image file named by SendUserFile, refuses non-images", async () => {
    const r = await readMedia(transcript, {
      transcript: { threadId: "t" },
      uuid: "bbbbbbbb-2",
      index: 0,
      source: "file",
    });
    expect(r.contentType).toBe("image/png");
    await expect(
      readMedia(transcript, { transcript: { threadId: "t" }, uuid: "bbbbbbbb-2", index: 1, source: "file" }),
    ).rejects.toThrow(/only image files/);
  });

  test("a hint is checked, not trusted: right, wrong, past the end", async () => {
    const q = { transcript: { threadId: "t" }, uuid: "aaaaaaaa-1", index: 0, source: "block" } as const;
    const length = Buffer.byteLength(JSON.stringify(lines[0]));
    for (const hint of [
      { start: 0, length },
      { start: length + 1, length: 20 },
      { start: length + 1, length: Buffer.byteLength(JSON.stringify(lines[1])) },
      { start: 5, length },
      { start: 1e9, length },
    ]) {
      expect(Buffer.from((await readMedia(transcript, q, hint)).body).toString("base64")).toBe(PNG_1PX);
    }
  });

  test("404s on unknown lines and indexes", async () => {
    await expect(
      readMedia(transcript, { transcript: { threadId: "t" }, uuid: "cccccccc-3", index: 0, source: "block" }),
    ).rejects.toThrow(/not found/);
    await expect(
      readMedia(transcript, { transcript: { threadId: "t" }, uuid: "aaaaaaaa-1", index: 5, source: "block" }),
    ).rejects.toThrow(/no image/);
  });
});
