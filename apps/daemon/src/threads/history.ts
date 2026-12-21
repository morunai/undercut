/**
 * Find in a terminal's history (QA P1 #7): search the whole tmux scrollback of a thread's pane and scroll the pane
 * (tmux copy mode) to a match, a page, the top, or back to live.
 *
 * - One tmux call captures the scrollback twice: logical lines (`capture-pane -J`, wrapped rows joined: what people
 *   search and read) and screen rows (what copy-mode offsets count). mapRows() aligns them, so every match knows the
 *   row it starts on: HistoryMatch.line, which POST …/scroll takes.
 * - Bounded: tmux keeps at most 50 000 rows per pane (history-limit); a regular expression gets a time budget and
 *   shapes known to backtrack catastrophically are refused.
 * - Copy mode belongs to the pane: scrolling moves the view for every client showing that thread.
 */
import {
  HISTORY_LIMIT_DEFAULT,
  HISTORY_LIMIT_MAX,
  type HistoryMatch,
  type HistoryRange,
  type HistorySearchResponse,
  type ScrollPosition,
  type ScrollRequest,
  type Thread,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Store } from "../interfaces";
import type { HistorySnapshot, PanePosition } from "../tmux/server";

/** Longest searched line (joined wrapped rows can be long); the rest of such a line is not searched. */
const MAX_LINE = 4000;
/** Wall-clock budget of one search. */
const SEARCH_BUDGET_MS = 1500;
/** Searched at a time; keystrokes and output of other terminals go in between. */
const STEP_MS = 4;

export interface HistoryTmux {
  paneRef(name: string): Promise<{ paneId: string } | undefined>;
  historySnapshot(paneId: string): Promise<HistorySnapshot>;
  panePosition(paneId: string): Promise<PanePosition>;
  scrollPane(
    paneId: string,
    action: { kind: "live" | "top" | "pageUp" | "pageDown" } | { kind: "offset"; offset: number },
  ): Promise<PanePosition>;
}

export interface HistoryQuery {
  q: string;
  regex?: boolean;
  caseSensitive?: boolean;
  limit?: number;
  context?: number;
}

const squash = (s: string) => s.replace(/\s+/g, "");

/**
 * Row where each joined line starts. A joined line is one or more consecutive rows (a wrapped line); rows are
 * consumed while their concatenation (whitespace ignored) is still a prefix of the joined line.
 */
export function mapRows(joined: readonly string[], rows: readonly string[]): number[] {
  const starts: number[] = [];
  let k = 0;
  for (const line of joined) {
    starts.push(Math.min(k, Math.max(0, rows.length - 1)));
    if (k >= rows.length) continue;
    const first = rows[k++] as string;
    // Nearly every line: one row, not wrapped.
    if (first === line) continue;
    const want = squash(line);
    let at = squash(first);
    // Characters of `want` the rows so far cover. Each row is compared at its own place only.
    let covered = want.startsWith(at) ? at.length : want.length;
    while (k < rows.length && covered < want.length) {
      at = squash(rows[k] as string);
      if (!want.startsWith(at, covered)) break;
      covered += at.length;
      k++;
    }
  }
  return starts;
}

/**
 * Shapes that backtrack catastrophically on long lines: a repeated group that itself repeats (`(a+)+`, `(\d*)*`)
 * or a repeated alternation (`(a|aa)+`). Refused rather than risk blocking the daemon.
 */
function dangerous(pattern: string): boolean {
  const nested = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;
  const alternation = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*[+*{]/;
  return nested.test(pattern) || alternation.test(pattern);
}

export function compileQuery(query: HistoryQuery): RegExp {
  const q = query.q;
  if (q.length === 0 || q.length > 500) throw new CcxError("bad_request", "q must be 1-500 characters");
  const flags = query.caseSensitive ? "g" : "gi";
  if (!query.regex) return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  if (dangerous(q)) {
    throw new CcxError("bad_request", "that regular expression could take too long (nested repetition); simplify it");
  }
  try {
    return new RegExp(q, flags);
  } catch (err) {
    throw new CcxError("bad_request", `invalid regular expression: ${(err as Error).message}`);
  }
}

export function toScrollPosition(threadId: string, p: PanePosition): ScrollPosition {
  return {
    threadId,
    live: !p.inMode || p.offset === 0,
    offset: p.inMode ? p.offset : 0,
    historySize: p.historySize,
    paneHeight: p.paneHeight,
    topLine: Math.max(0, p.historySize - (p.inMode ? p.offset : 0)),
  };
}

type SearchResult = { matches: HistoryMatch[]; truncated: boolean };

/** Pure search over a snapshot: newest `limit` matches, oldest first, each with its row and context. */
export function searchSnapshot(
  snap: HistorySnapshot,
  query: HistoryQuery,
  now: () => number = () => performance.now(),
): SearchResult {
  const search = searchSteps(snap, query, now);
  for (;;) {
    const step = search.next();
    if (step.done) return step.value;
  }
}

/** The search in steps of a few milliseconds: the caller may let other work run at each `yield`. */
function* searchSteps(snap: HistorySnapshot, query: HistoryQuery, now: () => number): Generator<void, SearchResult> {
  const re = compileQuery(query);
  const limit = Math.min(Math.max(1, Math.floor(query.limit ?? HISTORY_LIMIT_DEFAULT)), HISTORY_LIMIT_MAX);
  const context = Math.min(Math.max(0, Math.floor(query.context ?? 2)), 10);
  const began = now();
  const starts = mapRows(snap.joined, snap.rows);
  yield;
  // The budget is for searching: the waits in between do not count.
  let left = SEARCH_BUDGET_MS - (now() - began);
  let since = now();
  const found: number[] = [];
  const ranges = new Map<number, HistoryRange[]>();
  let timedOut = false;
  // Newest first, so the budget and the limit keep the most recent matches.
  for (let i = snap.joined.length - 1; i >= 0; i--) {
    if ((i & 63) === 0) {
      const spent = now() - since;
      if (spent > left) {
        timedOut = true;
        break;
      }
      if (spent > STEP_MS) {
        left -= spent;
        yield;
        since = now();
      }
    }
    const text = (snap.joined[i] as string).slice(0, MAX_LINE);
    re.lastIndex = 0;
    const hits: HistoryRange[] = [];
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      hits.push({ start: m.index, end: m.index + m[0].length });
      if (hits.length >= 50) break;
    }
    if (hits.length === 0) continue;
    if (found.length === limit) {
      return { matches: build(found), truncated: true };
    }
    found.push(i);
    ranges.set(i, hits);
  }
  return { matches: build(found), truncated: timedOut };

  function build(indexes: number[]): HistoryMatch[] {
    return indexes
      .slice()
      .reverse()
      .map((i) => ({
        line: starts[i] ?? 0,
        text: snap.joined[i] as string,
        ranges: ranges.get(i) ?? [],
        before: snap.joined.slice(Math.max(0, i - context), i),
        after: snap.joined.slice(i + 1, i + 1 + context),
      }));
  }
}

async function searchInTurns(snap: HistorySnapshot, query: HistoryQuery): Promise<SearchResult> {
  const search = searchSteps(snap, query, () => performance.now());
  for (;;) {
    const step = search.next();
    if (step.done) return step.value;
    await new Promise((ok) => setImmediate(ok));
  }
}

/** Copy-mode offset that shows row `line` near the middle of the view (0 = live). */
export function offsetForLine(line: number, p: Pick<PanePosition, "historySize" | "paneHeight">): number {
  const offset = p.historySize - line + Math.floor(p.paneHeight / 2);
  return Math.max(0, Math.min(p.historySize, offset));
}

export class HistoryService {
  constructor(private readonly deps: { store: Pick<Store, "getThread">; tmux: HistoryTmux }) {}

  async search(threadId: string, query: HistoryQuery): Promise<HistorySearchResponse> {
    compileQuery(query); // 400 before any tmux work
    const paneId = await this.pane(threadId);
    const snap = await this.deps.tmux.historySnapshot(paneId);
    const { matches, truncated } = await searchInTurns(snap, query);
    return {
      threadId,
      query: query.q,
      regex: query.regex === true,
      lines: snap.joined.length,
      matches,
      truncated,
      position: toScrollPosition(threadId, snap),
    };
  }

  async position(threadId: string): Promise<ScrollPosition> {
    return toScrollPosition(threadId, await this.deps.tmux.panePosition(await this.pane(threadId)));
  }

  async scroll(threadId: string, req: ScrollRequest): Promise<ScrollPosition> {
    if ((req.line === undefined) === (req.to === undefined)) {
      throw new CcxError("bad_request", "give exactly one of line or to");
    }
    const paneId = await this.pane(threadId);
    let after: PanePosition;
    if (req.line !== undefined) {
      const now = await this.deps.tmux.panePosition(paneId);
      after = await this.deps.tmux.scrollPane(paneId, { kind: "offset", offset: offsetForLine(req.line, now) });
    } else {
      after = await this.deps.tmux.scrollPane(paneId, { kind: req.to as "live" | "top" | "pageUp" | "pageDown" });
    }
    return toScrollPosition(threadId, after);
  }

  private async pane(threadId: string): Promise<string> {
    const thread: Thread | undefined = this.deps.store.getThread(threadId);
    if (!thread) throw new CcxError("not_found", `thread ${threadId} not found`);
    if (thread.unmanaged || !thread.tmuxWindow) {
      throw new CcxError("conflict", "this conversation runs outside ccx: its terminal history is not here");
    }
    const ref = await this.deps.tmux.paneRef(thread.tmuxWindow);
    if (!ref) throw new CcxError("conflict", "this thread's terminal is not open right now (open the tab first)");
    return ref.paneId;
  }
}
