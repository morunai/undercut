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
import type { ParsedEntry, ParsedTranscript } from "./parsed";

/**
 * The active branch, oldest first, kept up to date as lines are added.
 *
 * As long as every step of the branch goes to an earlier line, the step from a line depends on that line alone, so the
 * branch above any of its lines is also the branch of that line: a new leaf only needs the walk up to the first line
 * that is already on the branch. A file that breaks this (a parent further down, a uuid written twice) is walked from
 * its leaf to its root.
 */
class ActiveBranch {
  readonly chain: ParsedEntry[] = [];
  /** Lines covered. */
  private lines = 0;
  /** Every step goes to an earlier line. */
  private ordered = true;
  /** Parents that were not in the file: a later line with that uuid changes the branch. */
  private readonly gaps = new Set<string>();

  update({ entries, byUuid }: ParsedTranscript): void {
    const leaf = entries.at(-1);
    if (!leaf || this.lines === entries.length) return;
    let splice = this.ordered && byUuid.get(leaf.uuid) === leaf;
    for (let i = this.lines; splice && this.gaps.size > 0 && i < entries.length; i++) {
      if (this.gaps.has((entries[i] as ParsedEntry).uuid)) splice = false;
    }
    this.lines = entries.length;
    if (!splice || !this.graft(leaf, entries, byUuid)) this.walk(leaf, entries, byUuid);
  }

  /** Position of the line with `uuid`, -1 when it is not on the branch. */
  indexOf(uuid: string, byUuid: ParsedTranscript["byUuid"]): number {
    // Otherwise the branch may hold the second line with this uuid.
    if (!this.ordered) return this.chain.findIndex((e) => e.uuid === uuid);
    const e = byUuid.get(uuid);
    return e && this.chain[e.place] === e ? e.place : -1;
  }

  /** From the leaf up to the first line on the branch. false (nothing changed) when a step does not go up. */
  private graft(leaf: ParsedEntry, entries: ParsedEntry[], byUuid: ParsedTranscript["byUuid"]): boolean {
    const added = [leaf];
    const gaps: string[] = [];
    let keep = 0;
    for (let cur = leaf; ; ) {
      const parentId: string | undefined = cur.parentUuid ?? cur.logicalParentUuid;
      if (!parentId) break;
      let next: ParsedEntry | undefined = byUuid.get(parentId);
      if (!next) {
        gaps.push(parentId);
        next = entries[cur.index - 1];
        if (!next) break;
        // The line above may be the second one with its uuid.
        if (byUuid.get(next.uuid) !== next) return false;
      }
      if (next.index >= cur.index) return false;
      if (this.chain[next.place] === next) {
        keep = next.place + 1;
        break;
      }
      added.push(next);
      cur = next;
    }
    this.chain.length = keep;
    for (const e of added.reverse()) this.push(e);
    for (const id of gaps) this.gaps.add(id);
    return true;
  }

  private walk(leaf: ParsedEntry, entries: ParsedEntry[], byUuid: ParsedTranscript["byUuid"]): void {
    this.chain.length = 0;
    this.gaps.clear();
    this.ordered = byUuid.get(leaf.uuid) === leaf;
    const up: ParsedEntry[] = [];
    const visited = new Set<string>();
    let cur: ParsedEntry | undefined = leaf;
    while (cur && !visited.has(cur.uuid)) {
      visited.add(cur.uuid);
      up.push(cur);
      const parentId: string | undefined = cur.parentUuid ?? cur.logicalParentUuid;
      if (!parentId) break;
      let next: ParsedEntry | undefined = byUuid.get(parentId);
      if (!next) {
        // Gap: the parent line is not in this file. Continue with the previous unvisited line.
        this.gaps.add(parentId);
        let i: number = cur.index - 1;
        while (i >= 0 && visited.has((entries[i] as ParsedEntry).uuid)) i--;
        next = entries[i];
        if (next && byUuid.get(next.uuid) !== next) this.ordered = false;
      }
      if (next && next.index >= cur.index) this.ordered = false;
      cur = next;
    }
    for (const e of up.reverse()) this.push(e);
  }

  private push(e: ParsedEntry): void {
    e.place = this.chain.length;
    this.chain.push(e);
  }
}

/** By `entries`, which every later parse of the same file shares. */
const branches = new WeakMap<ParsedEntry[], ActiveBranch>();

function branchOf(parsed: ParsedTranscript): ActiveBranch {
  let branch = branches.get(parsed.entries);
  if (!branch) {
    branch = new ActiveBranch();
    branches.set(parsed.entries, branch);
  }
  branch.update(parsed);
  return branch;
}

/** Chain entries of the active branch, oldest first. */
export function activeChain(parsed: ParsedTranscript): readonly ParsedEntry[] {
  return branchOf(parsed).chain;
}

/** Fold `isCompactSummary` lines into the boundary they follow. */
function withSummary(
  entry: ParsedEntry,
  messages: TranscriptMessage[],
  summaries: ParsedTranscript["summaries"],
): TranscriptMessage[] {
  const s = summaries.get(entry.uuid);
  if (!s) return messages;
  return messages.map((m) => {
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
  /** Lines of the page that show messages, oldest first. */
  entries: ParsedEntry[];
  nextCursor?: string;
}

/**
 * The lines of one page of the active chain, ending just before `cursor` (or at the newest message).
 * Pages are cut at line boundaries, so a page may exceed `limit` by the blocks of one line.
 */
export function pageEntries(parsed: ParsedTranscript, opts: { limit: number; cursor?: string }): ChainPage {
  const branch = branchOf(parsed);
  const { chain } = branch;
  let end = chain.length;
  if (opts.cursor !== undefined) {
    end = branch.indexOf(decodeCursor(opts.cursor), parsed.byUuid);
    if (end < 0 || (chain[end] as ParsedEntry).count === 0)
      throw new CcxError("bad_request", "transcript cursor no longer on the active chain; reload");
  }
  const page: ChainPage = { entries: [] };
  let count = 0;
  for (let i = end - 1; i >= 0; i--) {
    const e = chain[i] as ParsedEntry;
    if (e.count === 0) continue;
    if (count >= opts.limit) {
      page.nextCursor = encodeCursor((page.entries.at(-1) as ParsedEntry).uuid);
      break;
    }
    page.entries.push(e);
    count += e.count;
  }
  page.entries.reverse();
  return page;
}

/** The messages a page shows; `messages` holds those of each of its lines. */
export function pageMessages(
  parsed: ParsedTranscript,
  entries: readonly ParsedEntry[],
  messages: readonly TranscriptMessage[][],
): TranscriptMessage[] {
  return entries.flatMap((e, i) => withSummary(e, messages[i] ?? [], parsed.summaries));
}
