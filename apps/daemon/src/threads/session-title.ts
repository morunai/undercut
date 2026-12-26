/**
 * Session names follow thread titles, both ways (daemon config `syncSessionTitle`, default on).
 *
 * Claude Code names a session with two transcript lines, written by `/rename <name>` and `claude --name <name>`
 * (VERIFIED 2.1.347; the name `claude --resume` lists):
 *
 *   {"type":"custom-title","customTitle":"<name>","sessionId":"<id>"}
 *   {"type":"agent-name","agentName":"<name>","sessionId":"<id>"}
 *
 * ccx → Claude: a title set in ccx (PATCH title, `rename_thread`) names the thread's active session.
 * - claude runs in the thread's own pane, idle at an empty prompt: `/rename <title>` through the gated injector
 *   (DaemonThreadService.deliverSessionTitle; never into a shell, a dialog or a busy turn);
 * - claude runs but cannot take it now: queued (latest title wins) and applied when the thread is next idle (a few
 *   retries in between); ccx starting claude for the thread meanwhile passes `--name=<title>` instead;
 * - no claude runs for the session: the two lines above are appended to its transcript, only when nothing writes it
 *   (no claude of ccx's on it, none outside on it or on an unknown session in its folder, quiet for a few seconds,
 *   no partial last line). Otherwise it stays queued.
 *
 * Claude → ccx: a `custom-title` of a thread's active session (`/rename` in the TUI, `--name`, another terminal)
 * becomes the thread's title with titleSource `user`. Not bounced back: the value ccx sent (or is sending) is
 * recognised, repeats are ignored (Claude re-appends the name every turn), the first name seen in a file that
 * existed before the daemon started is only a baseline unless a `/rename` came with it, and Claude's automatic fork
 * names (`… (Branch)`, `… (Branch 2)`) are not a person's. An `ai-title` only feeds the automatic titles (never over
 * a user's title).
 */
import { closeSync, appendFileSync as fsAppend, fstatSync, openSync, readSync } from "node:fs";
import type { Thread } from "@ccx/protocol";
import type { EventBus, Store, Unsubscribe } from "../interfaces";
import { singleLine } from "../text";

/** What delivering a title to a running claude did. */
export type TitleDelivery = "sent" | "busy" | "absent";

/** The two lines Claude Code writes for a session name (exact shape and key order). */
export function sessionTitleLines(sessionId: string, title: string): string {
  return (
    `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId })}\n` +
    `${JSON.stringify({ type: "agent-name", agentName: title, sessionId })}\n`
  );
}

/**
 * Append the session-name lines to a transcript. false (nothing written) when the file is missing, empty, or ends in
 * a partial line (a writer is in the middle of a line).
 */
export function appendSessionTitle(path: string, sessionId: string, title: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, st.size - 1);
    if (last[0] !== 0x0a) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  // One O_APPEND write: both lines land together after whatever is there.
  fsAppend(path, sessionTitleLines(sessionId, title));
  return true;
}

/** Claude Code's automatic name for a forked/branched session. */
const AUTO_FORK_NAME = /\s\(Branch(?: \d+)?\)$/;

export function isAutoForkName(title: string): boolean {
  return AUTO_FORK_NAME.test(title);
}

function label(raw: string): string {
  return singleLine(raw).slice(0, 200).trim();
}

/** A title line of a thread's session, as the transcript pipeline saw it. */
export interface IngestedTitle {
  threadId: string;
  sessionId: string;
  source: "custom-title" | "ai-title";
  title: string;
  /** A `/rename` command came in the same batch (an explicit rename, not a re-append). */
  explicit: boolean;
  /** The file was born after the daemon started (read from its first byte). */
  newFile: boolean;
}

export interface SessionTitleSyncDeps {
  store: Pick<Store, "getThread" | "getSession">;
  bus: Pick<EventBus, "subscribe">;
  /** `/rename <title>` into the thread's claude when it is idle at its prompt (DaemonThreadService). */
  deliver(threadId: string, title: string): Promise<TitleDelivery>;
  /** True when no process may be writing the session's transcript (DaemonThreadService.sessionWriterFree). */
  writerFree(threadId: string, sessionId: string): Promise<boolean>;
  /** A name Claude gave the session → the thread's title (titleSource user), never synced back. */
  apply(threadId: string, title: string): void;
  /** An `ai-title`: automatic title only (DaemonThreadService.autoTitle). */
  autoTitle?(threadId: string, title: string): void;
  /** The session's transcript when the store has no path (TranscriptTailer.locate). */
  locate?(sessionId: string): Promise<string | undefined>;
  /** Pause between retries while claude is busy; 0 = only on the next idle. Default 3000. */
  retryMs?: number;
  /** Retries before waiting for the next idle. Default 20. */
  retries?: number;
  log?: (message: string, err?: unknown) => void;
}

interface Pending {
  title: string;
  attempts: number;
}

/** Values ccx sent per session, newest last (echo recognition). */
const SENT_MAX = 8;

export class SessionTitleSync {
  private readonly pending = new Map<string, Pending>();
  private readonly sent = new Map<string, string[]>();
  private readonly lastSeen = new Map<string, string>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsub: Unsubscribe;
  private stopped = false;

  constructor(private readonly deps: SessionTitleSyncDeps) {
    this.unsub = deps.bus.subscribe((e) => {
      if (e.type === "thread.status") {
        const s = e.payload.status;
        if ((s === "idle" || s === "done") && this.pending.has(e.payload.threadId)) {
          this.resetAttempts(e.payload.threadId);
          void this.flush(e.payload.threadId);
        }
      } else if (e.type === "session.started") {
        if (this.pending.has(e.payload.session.threadId)) void this.flush(e.payload.session.threadId);
      } else if (e.type === "thread.deleted") {
        this.forget(e.payload.threadId);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsub();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** The title queued for a thread (tests, launch). */
  pendingTitle(threadId: string): string | undefined {
    return this.pending.get(threadId)?.title;
  }

  /** ccx set the thread's title: name its session (latest wins). Resolves when this attempt finished. */
  request(threadId: string, raw: string): Promise<void> {
    const title = label(raw);
    const thread = this.deps.store.getThread(threadId);
    // Only Claude Code has `/rename` and these lines.
    if (!title || !thread || thread.agent) return Promise.resolve();
    const sid = thread.activeSessionId;
    // Dedupe by value: the session already has it (ccx sent it, or Claude reported it).
    if (!this.pending.has(threadId) && sid && (this.latestSent(sid) === title || this.lastSeen.get(sid) === title)) {
      return Promise.resolve();
    }
    this.pending.set(threadId, { title, attempts: 0 });
    return this.flush(threadId);
  }

  /**
   * ccx is about to start claude for the thread: the name to pass as `--name`, if any. A queued title is handed to the
   * launch; a new session (or fork) of a thread the user named gets that name.
   */
  launchName(
    thread: Pick<Thread, "id" | "kind" | "title" | "titleSource" | "activeSessionId">,
    newSession: boolean,
  ): string | undefined {
    if (thread.kind === "terminal") return undefined;
    const p = this.pending.get(thread.id);
    if (p) {
      this.pending.delete(thread.id);
      this.clearTimer(thread.id);
      if (thread.activeSessionId && !newSession) this.noteSent(thread.activeSessionId, p.title);
      return p.title;
    }
    return newSession && thread.titleSource === "user" ? label(thread.title) || undefined : undefined;
  }

  /** A title line of a thread's session was read from its transcript. */
  ingest(t: IngestedTitle): void {
    const thread = this.deps.store.getThread(t.threadId);
    if (!thread || thread.activeSessionId !== t.sessionId) return;
    const title = label(t.title);
    if (!title) return;
    if (t.source === "ai-title") {
      this.deps.autoTitle?.(t.threadId, title);
      return;
    }
    const prev = this.lastSeen.get(t.sessionId);
    this.lastSeen.set(t.sessionId, title);
    if (isAutoForkName(title)) return;
    const pending = this.pending.get(t.threadId);
    if (pending) {
      // ccx's newer name is on its way; its own echo settles it.
      if (pending.title === title) {
        this.pending.delete(t.threadId);
        this.clearTimer(t.threadId);
        this.noteSent(t.sessionId, title);
      }
      return;
    }
    const sent = this.sent.get(t.sessionId) ?? [];
    // An older value ccx sent, arriving late: not a rename.
    if (sent.includes(title) && sent.at(-1) !== title) return;
    if (prev === title) return;
    // Tailing began mid-file: the first name seen is Claude re-appending what the session had, unless a /rename
    // came with it.
    if (prev === undefined && !t.newFile && !t.explicit) return;
    if (thread.title === title && thread.titleSource === "user") return;
    this.sent.delete(t.sessionId);
    this.deps.apply(t.threadId, title);
  }

  /** Run (or join) the delivery attempt of a thread. */
  flush(threadId: string): Promise<void> {
    const current = this.running.get(threadId);
    if (current) return current.then(() => (this.pending.has(threadId) ? this.flush(threadId) : undefined));
    const run = this.attempt(threadId)
      .catch((err) => this.deps.log?.(`session title of ${threadId} not synced`, err))
      .finally(() => {
        if (this.running.get(threadId) === run) this.running.delete(threadId);
      });
    this.running.set(threadId, run);
    return run;
  }

  private async attempt(threadId: string): Promise<void> {
    this.clearTimer(threadId);
    const p = this.pending.get(threadId);
    if (!p || this.stopped) return;
    const thread = this.deps.store.getThread(threadId);
    if (!thread || thread.agent) {
      this.forget(threadId);
      return;
    }
    const sid = thread.activeSessionId;
    // No session yet: its SessionStart (session.started) or the next idle tries again.
    if (!sid) return;
    const result = thread.unmanaged ? "absent" : await this.deps.deliver(threadId, p.title);
    if (result === "sent") {
      this.settle(threadId, p, sid);
      return;
    }
    if (result === "absent") {
      const path = this.deps.store.getSession(sid)?.transcriptPath || (await this.deps.locate?.(sid));
      if (!path) {
        // A session without a transcript never got a message: nothing lists it, nothing to name.
        if (this.pending.get(threadId) === p) this.pending.delete(threadId);
        return;
      }
      if (await this.deps.writerFree(threadId, sid)) {
        // Checked again right before the write: a newer title or a started claude takes over.
        if (this.pending.get(threadId) === p && appendSessionTitle(path, sid, p.title)) {
          this.settle(threadId, p, sid);
          return;
        }
      }
    }
    this.retryLater(threadId, p);
  }

  private settle(threadId: string, p: Pending, sessionId: string): void {
    this.noteSent(sessionId, p.title);
    if (this.pending.get(threadId) === p) this.pending.delete(threadId);
  }

  private retryLater(threadId: string, p: Pending): void {
    const every = this.deps.retryMs ?? 3000;
    p.attempts++;
    if (every <= 0 || this.stopped || p.attempts > (this.deps.retries ?? 20)) return;
    const t = setTimeout(() => {
      this.timers.delete(threadId);
      void this.flush(threadId);
    }, every);
    (t as { unref?: () => void }).unref?.();
    this.timers.set(threadId, t);
  }

  private resetAttempts(threadId: string): void {
    const p = this.pending.get(threadId);
    if (p) p.attempts = 0;
  }

  private clearTimer(threadId: string): void {
    const t = this.timers.get(threadId);
    if (t) clearTimeout(t);
    this.timers.delete(threadId);
  }

  private forget(threadId: string): void {
    this.pending.delete(threadId);
    this.clearTimer(threadId);
  }

  private latestSent(sessionId: string): string | undefined {
    return this.sent.get(sessionId)?.at(-1);
  }

  private noteSent(sessionId: string, title: string): void {
    const list = (this.sent.get(sessionId) ?? []).filter((v) => v !== title);
    list.push(title);
    while (list.length > SENT_MAX) list.shift();
    this.sent.set(sessionId, list);
    this.lastSeen.set(sessionId, title);
  }
}
