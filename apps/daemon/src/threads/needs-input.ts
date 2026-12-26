/**
 * Keeps `needs_input` honest (Thread.pendingInput). Hooks set `needs_input` (PermissionRequest, Notification
 * permission_prompt) but some ways out of a dialog send no hook at all:
 *
 * - Esc / "No" on Claude's permission dialog interrupts the turn: no Stop, no PostToolUse, and the permission hook
 *   may keep waiting. Claude is back at its `❯` prompt while the thread still says `needs_input` (prompts → 409).
 * - A permission request expires (580 s) or its hook stops waiting while the dialog is still on screen: nothing is
 *   left for apps to answer, but Claude still waits.
 *
 * So while a thread is `needs_input` (and for a short while after one of its permission requests was cancelled or
 * expired) its pane is captured every couple of seconds and classified (tmux/screen.ts):
 *
 * - Claude at its prompt (empty or with type-ahead) in two consecutive samples → whatever card was still pending is
 *   cancelled (answered in the terminal) and the thread goes `idle`.
 * - The transcript has the result of the call a card asks about → answered in the terminal, the card is cancelled.
 * - Busy (`esc to interrupt`) in two consecutive samples with nothing pending → `working`.
 * - A dialog with nothing pending → stays `needs_input` with `pendingInput: {kind: "terminal", text}` so apps say
 *   "answer it in the terminal" (the summary of the request that expired, else the dialog's question).
 * - A dialog with a pending request: the card is answerable; pendingInput is cleared.
 *
 * The same check settles a turn whose end the hooks do not tell (`recheck`): one interrupted with Esc or the Stop
 * button sends no Stop, and after a Stop Claude may go on with a queued prompt, which no hook tells either.
 *
 * Cheap: nothing runs while no thread needs input; one tmux invocation per tick for all watched threads.
 */
import type { PendingInput, Thread, ThreadStatus, TranscriptMessage } from "@ccx/protocol";
import type { BusEvent, CaptureOptions, Clock, EventBus, Store, ThreadService, Unsubscribe } from "../interfaces";
import { agentList, BUSY, classifyScreen, stripAnsi } from "../tmux/screen";
import { parseActivity, showsTurnEnd } from "./activity";
import { asksFor, OpenCalls } from "./open-calls";

export interface NeedsInputWatcherDeps {
  store: Pick<Store, "getThread" | "listThreads" | "updateThread" | "listPermissions" | "latestPermission">;
  bus: Pick<EventBus, "publish" | "subscribe">;
  threads: Pick<ThreadService, "setStatus"> & {
    /** A turn ended and no hook told (DaemonThreadService.turnFinished). */
    turnFinished?(threadId: string, reply: string, at: number, failed?: boolean): void;
  };
  tmux: {
    capturePane(paneId: string, opts?: CaptureOptions): Promise<string>;
    /** All watched panes at once (falls back to capturePane per pane when it throws). */
    capturePanes?(paneIds: readonly string[], opts?: { ansi?: boolean }): Promise<Map<string, string>>;
  };
  /** The broker: cancel a card whose dialog is gone (answered in the terminal). */
  permissions?: { cancel(permissionId: string, reason: "answered_in_terminal"): unknown };
  clock: Clock;
  /** Default 2000 ms; 0 = no timer (call check()). */
  intervalMs?: number;
  /** How long a thread stays watched after one of its requests was cancelled or expired. Default 30 s. */
  suspectMs?: number;
  /** Samples after `recheck` (ms). Default [150, 450, 900]; [] when intervalMs is 0. */
  recheckDelaysMs?: readonly number[];
  log?: (message: string, err?: unknown) => void;
}

const INTERRUPTED = /^\[Request interrupted by user/;
/** An interruption older than this is history (a transcript read again), not the turn on screen. */
const INTERRUPTED_FRESH_MS = 60_000;
const RECHECK_MS = 5_000;

/** What one capture says. */
type Seen = "prompt" | "busy" | "dialog" | "other";

/** Requests older than this do not describe what is on screen now. */
const RECENT_MS = 15 * 60_000;
const TEXT_MAX = 200;

export function seenOf(capture: string): Seen {
  const state = classifyScreen(capture);
  // The terminal shows one of its agents: that tells nothing about the conversation's own turn or dialog.
  if (state !== "dialog" && agentList(capture)?.shown === "agent") return "other";
  // With text in the box only the working line tells.
  if (state === "ready" || state === "input_pending") {
    return parseActivity(capture)?.state === "working" ? "busy" : "prompt";
  }
  if (state === "dialog") return "dialog";
  if (state === "busy") return "busy";
  if (state === "unknown" && BUSY.test(stripAnsi(capture))) return "busy";
  return "other";
}

/** The screen without the input box and what is below it. */
function aboveBox(capture: string): string {
  const lines = stripAnsi(capture).split("\n");
  return lines
    .slice(
      0,
      Math.max(
        0,
        lines.findLastIndex((l) => /^[\s│┃|]*❯/.test(l)),
      ),
    )
    .join("\n");
}

/** The dialog's question (`Do you want to proceed?`), from the bottom of the screen. */
export function dialogQuestion(capture: string): string | undefined {
  const lines = stripAnsi(capture)
    .split("\n")
    .map((l) => l.replace(/^[\s│┃|╭╰─]+|[\s│┃|╮╯─]+$/g, "").trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string;
    if (/\?$/.test(line) && !line.startsWith("❯")) return line.slice(0, TEXT_MAX);
  }
  return undefined;
}

export class NeedsInputWatcher {
  private readonly watched = new Set<string>();
  /** Threads watched for a while after a request ended without a decision: threadId → until. */
  private readonly suspects = new Map<string, number>();
  /** Suspects whose turn may have ended or begun unseen: watched while `idle` too. */
  private readonly rechecked = new Set<string>();
  /** Rechecked after a Stop: `idle` if the screen never gives an answer. */
  private readonly ended = new Set<string>();
  /** The API error a working thread's transcript ends with: told once its screen shows that the turn is over. */
  private readonly failures = new Map<string, string>();
  /** Threads the screen just made idle with no word of an error: threadId → when (the transcript may be a moment late). */
  private readonly settled = new Map<string, number>();
  /** Samples to come of each recheck under way. */
  private readonly rechecks = new Map<string, ReturnType<typeof setTimeout>[]>();
  /** Consecutive identical samples per thread. */
  private readonly streak = new Map<string, { seen: Seen; count: number; above: string }>();
  private readonly calls = new OpenCalls();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private unsubscribe: Unsubscribe | undefined;
  private stopped = false;

  constructor(private readonly deps: NeedsInputWatcherDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.bus.subscribe((e) => this.onEvent(e));
    for (const t of this.deps.store.listThreads({ status: ["needs_input"] })) this.watched.add(t.id);
    // A pendingInput left by a previous run on a thread that moved on meanwhile.
    for (const t of this.deps.store.listThreads()) {
      if (t.pendingInput && t.status !== "needs_input") this.setPending(t.id, null);
    }
    // What the hooks said while the daemon was down is lost: a turn that began then shows as idle.
    const until = this.deps.clock.now() + 2 * RECHECK_MS;
    for (const t of this.deps.store.listThreads({ status: ["idle"] })) {
      if (t.unmanaged || !t.tmuxPaneId || (t.kind === "terminal" && !t.claudeRunning)) continue;
      this.suspects.set(t.id, until);
      this.rechecked.add(t.id);
    }
    if (this.suspects.size > 0 && this.deps.intervalMs !== 0) void this.check();
    this.arm();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.disarm();
    for (const timers of this.rechecks.values()) for (const t of timers) clearTimeout(t);
    this.rechecks.clear();
    await this.inFlight?.catch(() => undefined);
  }

  /** Threads looked at on each tick (tests). */
  get watching(): string[] {
    return [...new Set([...this.watched, ...this.suspects.keys()])];
  }

  /**
   * The hooks may not tell whether this thread's turn goes on: the screen decides, within about a second. `ended`: its
   * Stop has come, so without an answer it is idle. False: this thread has no screen to look at.
   */
  recheck(threadId: string, opts: { ended?: boolean } = {}): boolean {
    const thread = this.deps.store.getThread(threadId);
    if (this.stopped || !thread?.tmuxPaneId || thread.unmanaged || thread.agent) return false;
    if (opts.ended) {
      this.ended.add(threadId);
      this.streak.delete(threadId); // what was seen before the Stop says nothing
    }
    if (this.rechecks.has(threadId)) return true;
    const until = this.deps.clock.now() + RECHECK_MS;
    this.suspects.set(threadId, Math.max(until, this.suspects.get(threadId) ?? 0));
    this.rechecked.add(threadId);
    this.streak.delete(threadId);
    this.arm();
    const delays = this.deps.recheckDelaysMs ?? (this.deps.intervalMs === 0 ? [] : [150, 450, 900]);
    if (delays.length === 0) return true;
    const timers = delays.map((ms, i) =>
      setTimeout(() => {
        if (i === delays.length - 1) this.rechecks.delete(threadId);
        void this.sampleSoon(threadId);
      }, ms),
    );
    for (const t of timers) (t as { unref?: () => void }).unref?.();
    this.rechecks.set(threadId, timers);
    return true;
  }

  /** One pass over the watched threads (serialised). */
  check(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.pass()
      .catch((err) => this.deps.log?.("needs-input pass failed", err))
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async pass(): Promise<void> {
    const now = this.deps.clock.now();
    for (const [id, until] of this.suspects) {
      if (until > now) continue;
      const ended = this.ended.has(id);
      this.suspects.delete(id);
      this.rechecked.delete(id);
      this.ended.delete(id);
      if (ended && this.deps.store.getThread(id)?.status === "working") this.deps.threads.setStatus(id, "idle");
    }
    const threads = this.watching.flatMap((id) => this.target(id) ?? []);
    const screens = await this.captureAll(threads);
    for (const t of threads) {
      if (this.stopped) return;
      const screen = screens?.get(t.tmuxPaneId as string);
      try {
        if (screen !== undefined) this.apply(t, screen);
        else await this.sample(t.id);
      } catch (err) {
        this.deps.log?.(`needs-input check of ${t.id} failed`, err);
      }
    }
    if (this.watching.length === 0) this.disarm();
  }

  /** undefined: one by one instead (a single thread, or a pane that vanished). */
  private async captureAll(threads: readonly Thread[]): Promise<Map<string, string> | undefined> {
    const { tmux } = this.deps;
    if (threads.length < 2 || !tmux.capturePanes) return undefined;
    const panes = [...new Set(threads.map((t) => t.tmuxPaneId as string))];
    return tmux.capturePanes(panes, { ansi: true }).catch(() => undefined);
  }

  private onEvent(e: BusEvent): void {
    switch (e.type) {
      case "thread.status":
        this.statusChanged(e.payload.threadId, e.payload.status);
        break;
      case "permission.requested":
        // A card apps can answer: the terminal-only note no longer applies.
        if (this.deps.store.getThread(e.payload.permission.threadId)?.pendingInput) {
          this.setPending(e.payload.permission.threadId, null);
        }
        break;
      case "permission.resolved": {
        const p = e.payload.permission;
        if (p.status !== "expired" && p.status !== "cancelled") break;
        // Expired, or its hook stopped waiting / Claude moved on: recompute from the screen now and for a while.
        this.suspects.set(p.threadId, this.deps.clock.now() + (this.deps.suspectMs ?? 30_000));
        this.streak.delete(p.threadId);
        this.arm();
        void this.sampleSoon(p.threadId);
        break;
      }
      case "transcript.appended": {
        const { threadId, agentId, messages } = e.payload;
        // Another agent says itself when a question is answered or a turn is over.
        if (this.deps.store.getThread(threadId)?.agent) break;
        const done = this.calls.note(threadId, messages);
        if (done.length > 0) this.answered(threadId, done);
        const since = this.deps.clock.now() - INTERRUPTED_FRESH_MS;
        const stopped = messages.some((m) => m.kind === "user" && m.ts >= since && INTERRUPTED.test(m.text));
        if (stopped && !agentId && this.deps.store.getThread(threadId)?.status === "working") this.recheck(threadId);
        if (!agentId) this.noteFailure(threadId, messages, since);
        break;
      }
      case "thread.deleted":
        this.failures.delete(e.payload.threadId);
        this.settled.delete(e.payload.threadId);
        this.calls.forget(e.payload.threadId);
        this.forget(e.payload.threadId);
        break;
    }
  }

  /**
   * Claude Code sends no Stop for a turn that an API error or a usage limit ended. The error may also be one it tries
   * again after, so the screen has the last word; anything said after it (also the user's own interrupt) takes it back.
   */
  private noteFailure(threadId: string, messages: readonly TranscriptMessage[], since: number): void {
    for (const m of messages) {
      if (m.kind !== "system") this.failures.delete(threadId);
      else if (m.subtype === "api_error" && m.ts >= since && m.text) this.failures.set(threadId, m.text);
    }
    const failure = this.failures.get(threadId);
    if (failure === undefined) return;
    const status = this.deps.store.getThread(threadId)?.status;
    if (status === "working") {
      this.recheck(threadId);
      return;
    }
    this.failures.delete(threadId);
    const now = this.deps.clock.now();
    if (status === "idle" && now - (this.settled.get(threadId) ?? 0) < RECHECK_MS) {
      this.deps.threads.turnFinished?.(threadId, failure, now, true);
    }
  }

  /** The calls that have their results: whoever asked about them has the answer. */
  private answered(threadId: string, done: ReturnType<OpenCalls["note"]>): void {
    const pending = this.deps.store.listPermissions({ threadId, status: ["pending"] });
    if (pending.length === 0) return;
    for (const call of done) {
      const i = pending.findIndex((p) => asksFor(p, call));
      const [p] = i < 0 ? [] : pending.splice(i, 1);
      if (p) this.deps.permissions?.cancel(p.id, "answered_in_terminal");
    }
    if (pending.length === 0 && this.deps.store.getThread(threadId)?.status === "needs_input") {
      this.deps.threads.setStatus(threadId, "working");
    }
  }

  private statusChanged(threadId: string, status: ThreadStatus): void {
    this.streak.delete(threadId);
    this.settled.delete(threadId);
    if (status === "needs_input") {
      this.watched.add(threadId);
      this.arm();
      return;
    }
    this.watched.delete(threadId);
    if (this.deps.store.getThread(threadId)?.pendingInput) this.setPending(threadId, null);
  }

  private async sampleSoon(threadId: string): Promise<void> {
    // After the current pass (if any), so samples of one thread never overlap.
    await this.inFlight?.catch(() => undefined);
    if (!this.stopped) await this.sample(threadId).catch((err) => this.deps.log?.("needs-input check failed", err));
  }

  /** The thread when its screen matters now; else it is not watched any more. */
  private target(threadId: string): Thread | undefined {
    const thread = this.deps.store.getThread(threadId);
    // The screen of another agent than Claude cannot be read; it says itself when it waits (codex/link.ts).
    if (!thread || thread.unmanaged || !thread.tmuxPaneId || thread.agent) {
      this.forget(threadId);
      return undefined;
    }
    const suspect = this.suspects.has(threadId);
    const unsure = thread.status === "working" || (thread.status === "idle" && this.rechecked.has(threadId));
    if (thread.status !== "needs_input" && !(suspect && unsure)) {
      this.watched.delete(threadId);
      this.suspects.delete(threadId);
      this.rechecked.delete(threadId);
      this.ended.delete(threadId);
      return undefined;
    }
    return thread;
  }

  private async sample(threadId: string): Promise<void> {
    const thread = this.target(threadId);
    if (!thread) return;
    let capture: string;
    try {
      capture = await this.deps.tmux.capturePane(thread.tmuxPaneId as string, { ansi: true });
    } catch {
      return; // pane gone: the pane monitor handles it
    }
    this.apply(thread, capture);
  }

  /** `thread` as it was before its screen was captured. */
  private apply(thread: Thread, capture: string): void {
    const threadId = thread.id;
    const current = this.deps.store.getThread(threadId);
    if (!current || current.status !== thread.status) return; // moved on meanwhile
    const prev = this.streak.get(threadId);
    const above = aboveBox(capture);
    let seen = seenOf(capture);
    // A draft hides the footer, and a reply streams without a working line: then only its text moving tells.
    if (seen === "prompt" && classifyScreen(capture) === "input_pending" && !showsTurnEnd(capture)) {
      if (!prev) seen = "other";
      else if (prev.above !== above) seen = "busy";
    }
    const count = prev?.seen === seen ? prev.count + 1 : 1;
    this.streak.set(threadId, { seen, count, above });
    const pending = this.deps.store.listPermissions({ threadId, status: ["pending"] });

    if (seen === "dialog") {
      if (pending.length > 0) {
        if (current.pendingInput) this.setPending(threadId, null);
        return;
      }
      const note = this.describe(current, capture);
      if (current.status !== "needs_input") this.deps.threads.setStatus(threadId, "needs_input");
      const after = this.deps.store.getThread(threadId);
      if (after && (after.pendingInput?.text !== note.text || after.pendingInput?.toolName !== note.toolName)) {
        this.setPending(threadId, note);
      }
      return;
    }
    if (count < 2) return;
    if (seen === "prompt") {
      // The dialog is gone and Claude waits at its prompt (Esc / No in the TUI, or the turn was interrupted).
      for (const p of pending) this.deps.permissions?.cancel(p.id, "answered_in_terminal");
      // After a Stop its reply has been noted already.
      const unseen = current.status === "working" && !this.ended.has(threadId);
      const failure = this.failures.get(threadId);
      this.failures.delete(threadId);
      this.leave(threadId, "idle");
      if (unseen && failure !== undefined) {
        this.deps.threads.turnFinished?.(threadId, failure, this.deps.clock.now(), true);
      } else if (unseen) {
        this.settled.set(threadId, this.deps.clock.now());
        if (parseActivity(capture)?.state === "done") {
          this.deps.threads.turnFinished?.(threadId, "", this.deps.clock.now());
        }
      }
    } else if (seen === "busy" && pending.length === 0) {
      // Claude went on: it tried again, or took a queued prompt.
      this.failures.delete(threadId);
      this.leave(threadId, "working");
    }
  }

  private leave(threadId: string, status: ThreadStatus): void {
    const unsure = this.rechecked.has(threadId);
    this.forget(threadId);
    const thread = this.deps.store.getThread(threadId);
    if (!thread) return;
    if (thread.pendingInput) this.setPending(threadId, null);
    if (thread.status === status) return;
    if (thread.status === "needs_input" || thread.status === "working" || (unsure && thread.status === "idle")) {
      this.deps.threads.setStatus(threadId, status);
    }
  }

  /** What the terminal asks: the request that expired / stopped waiting, else the dialog's question. */
  private describe(thread: Thread, capture: string): PendingInput {
    const now = this.deps.clock.now();
    const last = this.deps.store.latestPermission(thread.id, ["expired", "cancelled"], now - RECENT_MS);
    const since = thread.pendingInput?.since ?? now;
    if (last) {
      const text = (last.summary || last.toolName).slice(0, TEXT_MAX);
      return { kind: "terminal", text, toolName: last.toolName, since };
    }
    return { kind: "terminal", text: dialogQuestion(capture) ?? "Claude is waiting for an answer", since };
  }

  private setPending(threadId: string, pending: PendingInput | null): void {
    const updated = this.deps.store.updateThread(threadId, { pendingInput: pending });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
  }

  private forget(threadId: string): void {
    this.watched.delete(threadId);
    this.suspects.delete(threadId);
    this.rechecked.delete(threadId);
    this.ended.delete(threadId);
    this.streak.delete(threadId);
  }

  private arm(): void {
    const every = this.deps.intervalMs ?? 2000;
    if (this.stopped || every <= 0 || this.timer || this.watching.length === 0) return;
    this.timer = setInterval(() => void this.check(), every);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
