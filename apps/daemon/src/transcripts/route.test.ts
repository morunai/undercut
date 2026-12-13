import { expect, test } from "bun:test";
import { CcxError } from "../errors";
import type { TranscriptQuery } from "../interfaces";
import { handleTranscriptRequest, parseTranscriptQuery } from "./route";

test("query parameters map to TranscriptQuery (TRANSCRIPT_PARAMS)", () => {
  expect(parseTranscriptQuery("thr_a", new URLSearchParams(""))).toEqual({ threadId: "thr_a" });
  expect(
    parseTranscriptQuery("thr_a", new URLSearchParams("sessionId=s1&agentId=a1&cursor=abc&limit=50&other=x")),
  ).toEqual({ threadId: "thr_a", sessionId: "s1", agentId: "a1", cursor: "abc", limit: 50 });
});

test.each(["-1", "1.5", "abc", "99999999"])("limit=%s is a 400", (limit) => {
  expect(() => parseTranscriptQuery("t", new URLSearchParams({ limit }))).toThrow(CcxError);
});

test("handler delegates to the tailer", async () => {
  const seen: TranscriptQuery[] = [];
  const page = await handleTranscriptRequest(
    {
      async page(q) {
        seen.push(q);
        return { threadId: q.threadId, sessionId: "s", messages: [] };
      },
    },
    "thr_a",
    new URLSearchParams("limit=2"),
  );
  expect(page).toEqual({ threadId: "thr_a", sessionId: "s", messages: [] });
  expect(seen).toEqual([{ threadId: "thr_a", limit: 2 }]);
});
