/**
 * D7 rendering order and paging for GET /v1/threads/:id/transcript.
 *
 * The active conversation is the chain from the newest leaf (last line with a uuid, file order) back
 * through `parentUuid`; an Esc-Esc rewind leaves an abandoned sibling branch in the same file, which this
 * skips. A `compact_boundary` (parentUuid null) is spliced to the pre-compact history through
 * `logicalParentUuid`. A parentUuid that names no line in the file (partial or redacted file) falls back
 * to the previous line in file order instead of ending the chain.
 */
import type { TranscriptMessage } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { ParsedEntry, ParsedTranscript } from "./file";

/** Chain entries of the active branch, oldest first. */
export function activeChain(parsed: ParsedTranscript): ParsedEntry[] {
  const { entries, byUuid } = parsed;
  let leafIndex = entries.length - 1;
  while (leafIndex >= 0 && !entries[leafIndex]?.uuid) leafIndex--;
  if (leafIndex < 0) return [];
  const out: ParsedEntry[] = [];
  const visited = new Set<string>();
  let cur: ParsedEntry | undefined = entries[leafIndex];
  while (cur?.uuid && !visited.has(cur.uuid)) {
    visited.add(cur.uuid);
    out.push(cur);
    const nextId: string | undefined = cur.parentUuid ?? cur.logicalParentUuid;
    if (!nextId) break;
    const next = byUuid.get(nextId);
    if (next) {
      cur = next;
      continue;
    }
    // Gap: the parent line is not in this file. Continue with the previous unvisited line.
    let i = cur.index - 1;
    while (i >= 0) {
      const e = entries[i] as ParsedEntry;
      if (e.uuid && !visited.has(e.uuid)) break;
      i--;
    }
    cur = i >= 0 ? entries[i] : undefined;
  }
  return out.reverse();
}

/** Fold `isCompactSummary` lines into the boundary they follow. */
function withSummaries(entry: ParsedEntry, summaries: Map<string, ParsedEntry>): TranscriptMessage[] {
  if (!entry.uuid) return entry.messages;
  const s = summaries.get(entry.uuid)?.compactSummary;
  if (!s) return entry.messages;
  return entry.messages.map((m) => {
    if (m.kind !== "compact_boundary") return m;
    const folded = { ...m, summary: s.text };
    if (s.truncated) folded.truncated = true;
    return folded;
  });
}

const CURSOR_PREFIX = "v1:";

export function encodeCursor(uuid: string): string {
  return Buffer.from(`${CURSOR_PREFIX}${uuid}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): string {
  let raw = "";
  try {
    raw = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    // fall through
  }
  if (!raw.startsWith(CURSOR_PREFIX) || raw.length === CURSOR_PREFIX.length) {
    throw new CcxError("bad_request", "invalid transcript cursor");
  }
  return raw.slice(CURSOR_PREFIX.length);
}

export interface ChainPage {
  messages: TranscriptMessage[];
  nextCursor?: string;
}

/**
 * One page of the active chain, oldest first, ending just before `cursor` (or at the newest message).
 * Pages are cut at line boundaries, so a page may exceed `limit` by the blocks of one line.
 */
export function pageChain(parsed: ParsedTranscript, opts: { limit: number; cursor?: string }): ChainPage {
  const summaries = new Map<string, ParsedEntry>();
  for (const e of parsed.entries) if (e.compactSummary?.boundaryUuid) summaries.set(e.compactSummary.boundaryUuid, e);
  const chain = activeChain(parsed).filter((e) => e.messages.length > 0);
  let end = chain.length;
  if (opts.cursor !== undefined) {
    const anchor = decodeCursor(opts.cursor);
    end = chain.findIndex((e) => e.uuid === anchor);
    if (end < 0) throw new CcxError("bad_request", "transcript cursor no longer on the active chain; reload");
  }
  let start = end;
  let count = 0;
  while (start > 0 && count < opts.limit) {
    start--;
    count += (chain[start] as ParsedEntry).messages.length;
  }
  const messages = chain.slice(start, end).flatMap((e) => withSummaries(e, summaries));
  const page: ChainPage = { messages };
  const first = chain[start];
  if (start > 0 && first?.uuid) page.nextCursor = encodeCursor(first.uuid);
  return page;
}
