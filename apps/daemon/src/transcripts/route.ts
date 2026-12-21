/**
 * GET /v1/threads/:id/transcript (ROUTES.transcript, TRANSCRIPT_PARAMS) — handler body for the server.
 * Wire it in server/http.ts (router owner):
 *
 *   router.add("GET", ROUTES.transcript.path, async (ctx, p) =>
 *     json(await handleTranscriptRequest(transcripts.tailer, p.id as string, ctx.url.searchParams)));
 *
 * Errors are CcxError: 404 unknown thread / session not in the thread, 400 bad limit / cursor / ids,
 * 409 duplicate session file (D2).
 */
import { TRANSCRIPT_PARAMS, type TranscriptPage } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { TranscriptQuery, TranscriptTailer } from "../interfaces";
import { parseMediaQuery, readMedia } from "./media";
import type { DefaultTranscriptTailer } from "./tailer";

export function parseTranscriptQuery(threadId: string, params: URLSearchParams): TranscriptQuery {
  const q: TranscriptQuery = { threadId };
  const sessionId = params.get(TRANSCRIPT_PARAMS.sessionId);
  if (sessionId) q.sessionId = sessionId;
  const agentId = params.get(TRANSCRIPT_PARAMS.agentId);
  if (agentId) q.agentId = agentId;
  const cursor = params.get(TRANSCRIPT_PARAMS.cursor);
  if (cursor) q.cursor = cursor;
  const limit = params.get(TRANSCRIPT_PARAMS.limit);
  if (limit !== null && limit !== "") {
    if (!/^\d{1,7}$/.test(limit))
      throw new CcxError("bad_request", `${TRANSCRIPT_PARAMS.limit} must be a positive integer`);
    q.limit = Number(limit);
  }
  return q;
}

export async function handleTranscriptRequest(
  tailer: Pick<TranscriptTailer, "page">,
  threadId: string,
  params: URLSearchParams,
): Promise<TranscriptPage> {
  return tailer.page(parseTranscriptQuery(threadId, params));
}

/** GET /v1/threads/:id/media: one image referenced by the transcript (see transcripts/media.ts). */
export async function handleMediaRequest(
  tailer: Pick<TranscriptTailer, "resolvePath"> & Partial<Pick<DefaultTranscriptTailer, "lineHint">>,
  threadId: string,
  params: URLSearchParams,
): Promise<Response> {
  const q = parseMediaQuery(threadId, params);
  const path = await tailer.resolvePath(q.transcript);
  if (!path) throw new CcxError("not_found", "this thread has no transcript yet");
  const { body, contentType } = await readMedia(path, q, tailer.lineHint?.(path, q.uuid));
  return new Response(body, {
    headers: { "content-type": contentType, "cache-control": "private, max-age=86400, immutable" },
  });
}
