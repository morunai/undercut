/**
 * Images referenced by a transcript (GET /v1/threads/:id/media, MEDIA_PARAMS).
 *
 * - `source=block`: image content blocks inside a line (screenshots pasted into the prompt, images returned by
 *   Read / screenshot tools). They are counted in document order: top-level `image` blocks and `image` blocks
 *   nested in a `tool_result`'s content, in the order they appear. The normalizer uses the same walk to fill
 *   `images: ImageRef[]`, so `(uuid, index)` names one block.
 * - `source=file`: a path listed in a `SendUserFile` tool_use of that line. Only image files under
 *   MEDIA_MAX_BYTES are served, so a (possibly prompt-injected) transcript cannot turn this route into an
 *   arbitrary file reader.
 */
import { realpathSync, statSync } from "node:fs";
import { extname } from "node:path";
import { type ImageRef, MEDIA_MAX_BYTES, MEDIA_PARAMS } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import type { TranscriptQuery } from "../interfaces";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ImageBlock {
  index: number;
  mediaType: string;
  data: string;
}

/** Every base64 image block of a message's content, in document order, with the block that holds it. */
export function walkImages(content: unknown): { image: ImageBlock; holder: Obj | undefined }[] {
  const out: { image: ImageBlock; holder: Obj | undefined }[] = [];
  if (!Array.isArray(content)) return out;
  const take = (b: Obj, holder: Obj | undefined) => {
    const src = isObj(b.source) ? b.source : undefined;
    if (b.type !== "image" || !src || src.type !== "base64" || typeof src.data !== "string") return;
    const mediaType = typeof src.media_type === "string" ? src.media_type : "image/png";
    out.push({ image: { index: out.length, mediaType, data: src.data }, holder });
  };
  for (const b of content) {
    if (!isObj(b)) continue;
    if (b.type === "image") take(b, undefined);
    else if (b.type === "tool_result" && Array.isArray(b.content)) {
      for (const inner of b.content) if (isObj(inner)) take(inner, b);
    }
  }
  return out;
}

/** ImageRefs for the top level of a line, and per tool_result block. */
export function imageRefs(content: unknown): { topLevel: ImageRef[]; byBlock: Map<Obj, ImageRef[]> } {
  const topLevel: ImageRef[] = [];
  const byBlock = new Map<Obj, ImageRef[]>();
  for (const { image, holder } of walkImages(content)) {
    const ref = { index: image.index, mediaType: image.mediaType };
    if (!holder) topLevel.push(ref);
    else byBlock.set(holder, [...(byBlock.get(holder) ?? []), ref]);
  }
  return { topLevel, byBlock };
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
};

export interface MediaQuery {
  transcript: TranscriptQuery;
  uuid: string;
  index: number;
  source: "block" | "file";
}

export function parseMediaQuery(threadId: string, params: URLSearchParams): MediaQuery {
  const uuid = params.get(MEDIA_PARAMS.uuid) ?? "";
  if (!/^[A-Za-z0-9-]{8,64}$/.test(uuid)) throw new CcxError("bad_request", `${MEDIA_PARAMS.uuid} is required`);
  const rawIndex = params.get(MEDIA_PARAMS.index) ?? "0";
  if (!/^\d{1,4}$/.test(rawIndex)) throw new CcxError("bad_request", `${MEDIA_PARAMS.index} must be a small integer`);
  const source = params.get(MEDIA_PARAMS.source) ?? "block";
  if (source !== "block" && source !== "file")
    throw new CcxError("bad_request", `${MEDIA_PARAMS.source} must be block or file`);
  const transcript: TranscriptQuery = { threadId };
  const sessionId = params.get(MEDIA_PARAMS.sessionId);
  if (sessionId) transcript.sessionId = sessionId;
  const agentId = params.get(MEDIA_PARAMS.agentId);
  if (agentId) transcript.agentId = agentId;
  return { transcript, uuid, index: Number(rawIndex), source };
}

/** The line whose `uuid` is `uuid`, parsed; undefined when absent. Lines are matched textually first (cheap). */
export async function findLine(path: string, uuid: string): Promise<Obj | undefined> {
  const text = await Bun.file(path).text();
  const needle = `"uuid":"${uuid}"`;
  let at = text.indexOf(needle);
  while (at !== -1) {
    const start = text.lastIndexOf("\n", at) + 1;
    const endNl = text.indexOf("\n", at);
    const line = text.slice(start, endNl === -1 ? text.length : endNl);
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isObj(parsed) && parsed.uuid === uuid) return parsed;
    } catch {
      // partial / malformed line: keep looking
    }
    at = text.indexOf(needle, at + needle.length);
  }
  return undefined;
}

/** Bytes + content type of the requested image. Throws CcxError(not_found / bad_request). */
export async function readMedia(path: string, q: MediaQuery): Promise<{ body: Uint8Array; contentType: string }> {
  const line = await findLine(path, q.uuid);
  if (!line) throw new CcxError("not_found", `line ${q.uuid} not found in the transcript`);
  const content = isObj(line.message) ? line.message.content : undefined;

  if (q.source === "block") {
    const hit = walkImages(content)[q.index];
    if (!hit) throw new CcxError("not_found", `no image ${q.index} in line ${q.uuid}`);
    const body = Buffer.from(hit.image.data, "base64");
    if (body.byteLength > MEDIA_MAX_BYTES) throw new CcxError("bad_request", "image too large");
    return { body: new Uint8Array(body), contentType: hit.image.mediaType };
  }

  // source=file: a path from a SendUserFile tool_use in this line.
  const files: string[] = [];
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!isObj(b) || b.type !== "tool_use" || b.name !== "SendUserFile") continue;
      const input = isObj(b.input) ? b.input : {};
      if (Array.isArray(input.files)) for (const f of input.files) if (typeof f === "string") files.push(f);
    }
  }
  const file = files[q.index];
  if (!file) throw new CcxError("not_found", `no SendUserFile path ${q.index} in line ${q.uuid}`);
  // Never block the event loop on a TCC prompt for a file in a privacy folder ccx may not access yet, and never
  // ask for a folder only because a transcript mentions a file there.
  if (!folderGate().mayTouch(file)) throw new CcxError("unavailable", "the file is in a folder ccx may not access");
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    throw new CcxError("not_found", "file no longer exists");
  }
  const contentType = IMAGE_TYPES[extname(real).toLowerCase()];
  if (!contentType) throw new CcxError("bad_request", "only image files are served");
  const st = statSync(real);
  if (!st.isFile() || st.size > MEDIA_MAX_BYTES) throw new CcxError("bad_request", "not a file or too large");
  return { body: new Uint8Array(await Bun.file(real).arrayBuffer()), contentType };
}
