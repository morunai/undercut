/** Thread.unread: what finished in a thread and no app has shown since. */
import type { Thread, ThreadStatus, ThreadUnread } from "@ccx/protocol";

const TEXT_MAX = 300;

/** The last line of a reply that says something, without Markdown marks: often the question or the result. */
export function lastLine(reply: string): string {
  const lines = reply.split(/\r?\n/).filter((l) => /[\p{L}\p{N}]/u.test(l) && !/^\s*(```|~~~)/.test(l));
  const line = (lines.at(-1) ?? "")
    .replace(/^\s*(?:>\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/, "")
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1).trimEnd()}…` : line;
}

/**
 * Signals of a fault, by macOS name and number. Hang-up, interrupt, term and kill are how quitting, a shutdown or a
 * take-over end claude: never a crash.
 */
const CRASH_SIGNALS = new Set("ill trap abrt emt fpe bus segv sys 4 5 6 7 8 10 11 12".split(" "));
/** 128 + hang-up, interrupt, kill, term: claude ended by one of those signals itself. */
const ASKED_CODES = new Set([129, 130, 137, 143]);

/**
 * What a status change does to it: working again clears it (null); claude that crashed (an exit code, or a fault
 * signal) with no SessionEnd sets it. undefined: unchanged. A finished turn is DaemonThreadService.turnFinished.
 */
export function unreadAfter(before: Thread, status: ThreadStatus, now: number): ThreadUnread | null | undefined {
  if (status === "working") return before.unread ? null : undefined;
  if (before.unmanaged) return undefined;
  const exit = before.lastExit;
  const fault = (!!exit?.code && !ASKED_CODES.has(exit.code)) || (!!exit?.signal && CRASH_SIGNALS.has(exit.signal));
  const crashed = status === "exited" && exit?.what === "claude" && fault && !exit.reason;
  return status === "failed" || crashed ? { at: now } : undefined;
}
