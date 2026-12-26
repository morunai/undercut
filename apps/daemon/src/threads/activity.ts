/**
 * Working indicator (ThreadActivity): what Claude Code's TUI shows about the current turn, scraped from the
 * thread's pane so clients can render it like the official Claude app.
 *
 *   working   `✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)`   (glyph and verb vary every frame)
 *   done      `✻ Brewed for 36s`                                        (printed when the turn ends)
 *
 * Cheap by construction: one `capture-pane` (visible screen only, no scrollback, no escapes) per `working` thread
 * per tick (default 1 s), one timer for all threads, nothing at all while no thread is working. When a thread
 * leaves `working`, one or two follow-up captures pick up the done line; then polling stops for it.
 *
 * The same captures tell when a `working` thread's turn is over although no hook said so (Esc typed in the terminal, a
 * lost Stop): `onTurnOver`.
 *
 * Only the lines just above the input box are searched (the spinner sits there), so assistant text that happens
 * to look like a spinner line further up the transcript is never matched.
 */
import type { Thread, ThreadActivity, ThreadStatus } from "@ccx/protocol";
import type { BusEvent, Clock, EventBus, Store, Unsubscribe } from "../interfaces";
import { agentList, BOX_RULE, classifyScreen, stripAnsi } from "../tmux/screen";

export interface ParsedActivity {
  state: ThreadActivity["state"];
  glyph: string;
  verb: string;
  elapsedSec?: number;
  tokens?: number;
  tokensDirection?: "up" | "down";
  text: string;
}

/** How many non-empty lines above the input box are searched. */
const SEARCH_LINES = 8;
/** A spinner glyph: one symbol that is not a letter, digit, space or TUI chrome (prompt, box, tree). */
const GLYPH = String.raw`([^\p{L}\p{N}\s❯>│┃|⎿─━$#%])`;
const VERB = String.raw`(\p{Lu}[\p{L}'’-]*(?: [\p{Ll}'’-]+){0,3})`;
const WORKING = new RegExp(String.raw`^${GLYPH}\s{1,3}${VERB}(?:…|\.\.\.)\s*(?:\(([^()]*)\))?\s*(.*)$`, "u");
const DONE = new RegExp(
  String.raw`^${GLYPH}\s{1,3}(\p{Lu}[\p{L}'’-]*)\s+for\s+((?:\d+h\s*)?(?:\d+m\s*)?(?:\d+(?:\.\d+)?s)?)(?=$|\s|·|\()(.*)$`,
  "u",
);
const DURATION = /^(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)(?:\.\d+)?s)?$/;
const TOKENS = /([↑↓])\s*([\d.,]+)\s*([kKmM])?\s*tokens?/;
const PROMPT_LINE = /^[\s│┃|]*❯/;

const INTERRUPTED = /^[\s⎿]*(?:\S\s+)?Interrupted\s*·/;

/** The last thing above the input box says the turn is over: `Interrupted · …`, or the done line. */
export function showsTurnEnd(capture: string): boolean {
  const lines = stripAnsi(capture).split("\n");
  const box = lines.findLastIndex((l) => PROMPT_LINE.test(l));
  if (box < 0) return false;
  // Between the two: the box's border and hints on the right (`◐ medium · /effort`).
  const above = lines.slice(0, box).filter((l) => l.trim() !== "" && !BOX_RULE.test(l) && !/^\s{15,}\S/.test(l));
  const last = above.at(-1) ?? "";
  // A narrow pane wraps the sentence.
  return [last, above.at(-2) ?? ""].some((l) => INTERRUPTED.test(l)) || parseActivityLine(last)?.state === "done";
}

/** Seconds of a `1h 2m 3s` / `36s` / `2m` duration; undefined when not a duration. */
export function parseDuration(raw: string): number | undefined {
  const s = raw.trim();
  if (s === "") return undefined;
  const m = DURATION.exec(s);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return undefined;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/** `1.5k` → 1500, `12,345` → 12345, `2M` → 2000000. */
export function parseTokenCount(num: string, unit: string | undefined): number | undefined {
  const n = Number(num.replaceAll(",", ""));
  if (!Number.isFinite(n)) return undefined;
  const mult = unit === undefined ? 1 : unit.toLowerCase() === "k" ? 1_000 : 1_000_000;
  return Math.round(n * mult);
}

/** Parse one line (ANSI already removed, leading spaces allowed). */
export function parseActivityLine(line: string): ParsedActivity | undefined {
  const text = line.trim();
  if (text.length > 300) return undefined;
  const done = DONE.exec(text);
  if (done) {
    const elapsed = parseDuration(done[3] ?? "");
    if (elapsed === undefined) return undefined;
    return { state: "done", glyph: done[1] as string, verb: done[2] as string, elapsedSec: elapsed, text };
  }
  const w = WORKING.exec(text);
  if (!w) return undefined;
  const meta = w[3];
  // Without the parenthesised meta the line must end at the ellipsis (a bare `✢ Thinking…` frame).
  if (meta === undefined && (w[4] ?? "").trim() !== "") return undefined;
  const out: ParsedActivity = { state: "working", glyph: w[1] as string, verb: w[2] as string, text };
  for (const part of (meta ?? "").split(/[·•]/)) {
    const p = part.trim();
    const secs = parseDuration(p);
    if (secs !== undefined && out.elapsedSec === undefined) {
      out.elapsedSec = secs;
      continue;
    }
    const t = TOKENS.exec(p);
    if (t && out.tokens === undefined) {
      const n = parseTokenCount(t[2] as string, t[3]);
      if (n !== undefined) {
        out.tokens = n;
        out.tokensDirection = t[1] === "↑" ? "up" : "down";
      }
    }
  }
  return out;
}

/**
 * The working/done line of a capture: the bottom-most match among the few non-empty lines above the input box
 * (the `❯` line and its top border). Without an input box on screen (a dialog), the bottom of the screen is used.
 */
export function parseActivity(capture: string): ParsedActivity | undefined {
  const lines = stripAnsi(capture).split("\n");
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROMPT_LINE.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  // Skip the box's top border.
  while (end > 0 && (BOX_RULE.test(lines[end - 1] ?? "") || (lines[end - 1] ?? "").trim() === "")) end--;
  let seen = 0;
  for (let i = end - 1; i >= 0 && seen < SEARCH_LINES; i--) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    seen++;
    // A narrow pane wraps `(12s · ↓ 1.5k tokens)`.
    const wrapped = /…\s*\([^)]*$/.test(line);
    const hit = parseActivityLine(
      wrapped
        ? lines
            .slice(i, Math.min(i + 3, end))
            .map((l) => l.trim())
            .join(" ")
        : line,
    );
    if (hit) return hit;
  }
  return undefined;
}

export interface ActivityMonitorDeps {
  store: Pick<Store, "getThread" | "listThreads">;
  tmux: {
    capturePane(paneId: string): Promise<string>;
    /** One tmux call for every working pane (falls back to capturePane per pane when it throws). */
    capturePanes?(paneIds: readonly string[]): Promise<Map<string, string>>;
  };
  bus: Pick<EventBus, "publish" | "subscribe">;
  clock: Clock;
  /** A working thread's screen looks as if its turn is over (NeedsInputWatcher.recheck settles it). */
  onTurnOver?: (threadId: string) => void;
  /** Poll period while a thread is working. Default 1000 ms; 0 = no timer (call tick() yourself). */
  intervalMs?: number;
  /** Delays of the captures after a thread leaves `working` (done line). Default [300, 1200] ms. */
  settleDelaysMs?: number[];
  log?: (message: string, err?: unknown) => void;
}

/** Publishes `thread.activity` for working threads; keeps the latest per thread for snapshots. */
export class ActivityMonitor {
  private readonly current = new Map<string, ThreadActivity>();
  private readonly working = new Set<string>();
  /** Working threads whose turn has written nothing yet. */
  private readonly unanswered = new Set<string>();
  /** The last capture of a working thread, when it was at an empty prompt. */
  private readonly atRest = new Map<string, string>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private unsubscribe: Unsubscribe | undefined;
  private stopped = false;

  constructor(private readonly deps: ActivityMonitorDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.bus.subscribe((e) => this.onEvent(e));
    for (const t of this.deps.store.listThreads({ status: ["working"] })) if (!t.agent) this.working.add(t.id);
    this.arm();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.disarm();
    for (const timers of this.settling.values()) for (const t of timers) clearTimeout(t);
    this.settling.clear();
    await this.inFlight?.catch(() => undefined);
  }

  /** Activities for snapshots. */
  list(): ThreadActivity[] {
    return [...this.current.values()];
  }

  get(threadId: string): ThreadActivity | undefined {
    return this.current.get(threadId);
  }

  /** Threads currently polled (tests, perf). */
  get polling(): number {
    return this.working.size;
  }

  /** One pass over the working threads (serialised). */
  tick(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.pass().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async pass(): Promise<void> {
    const ids = [...this.working];
    const batch = this.deps.tmux.capturePanes;
    if (batch && ids.length > 1) {
      const panes = new Map<string, string>();
      for (const id of ids) {
        const pane = this.deps.store.getThread(id)?.tmuxPaneId;
        if (pane) panes.set(id, pane);
      }
      try {
        const screens = await batch.call(this.deps.tmux, [...panes.values()]);
        for (const [id, pane] of panes) {
          const screen = screens.get(pane);
          if (screen !== undefined) this.apply(id, "working", screen);
        }
        return;
      } catch {
        // A pane vanished: capture one by one below.
      }
    }
    await Promise.all(ids.map((id) => this.sample(id, "working")));
  }

  private onEvent(e: BusEvent): void {
    if (e.type === "thread.status") this.statusChanged(e.payload.threadId, e.payload.status);
    else if (e.type === "transcript.partial") this.unanswered.delete(e.payload.threadId);
    else if (e.type === "transcript.appended") {
      const { threadId, agentId, messages } = e.payload;
      if (agentId || messages.length === 0) return;
      if (messages.at(-1)?.kind !== "user") this.unanswered.delete(threadId);
      else if (this.working.has(threadId)) this.unanswered.add(threadId); // a queued prompt begins its own turn
    } else if (e.type === "thread.deleted") this.forget(e.payload.threadId, false);
  }

  /** For an agent that says itself what it does (codex/link.ts): its screen is not read. */
  report(threadId: string, activity: Omit<ThreadActivity, "threadId" | "updatedAt"> | undefined): void {
    if (this.stopped) return;
    if (!activity) {
      this.clear(threadId);
      return;
    }
    const prev = this.current.get(threadId);
    this.current.set(threadId, { ...activity, threadId, updatedAt: this.deps.clock.now() });
    // Clients count the seconds from `startedAt`.
    const news = (["state", "verb", "startedAt", "tokens"] as const).some((k) => prev?.[k] !== activity[k]);
    if (news) this.deps.bus.publish("thread.activity", { threadId, activity: this.current.get(threadId) }, threadId);
  }

  private statusChanged(threadId: string, status: ThreadStatus): void {
    if (this.deps.store.getThread(threadId)?.agent) {
      if (status !== "working" && status !== "needs_input" && status !== "idle") this.clear(threadId);
      return;
    }
    if (status === "working") {
      this.cancelSettle(threadId);
      if (!this.working.has(threadId)) {
        this.working.add(threadId);
        this.unanswered.add(threadId);
        // A done line from the previous turn no longer applies.
        if (this.current.get(threadId)?.state === "done") this.clear(threadId);
        this.arm();
        void this.sample(threadId, "working");
      }
      return;
    }
    this.unanswered.delete(threadId);
    this.atRest.delete(threadId);
    if (!this.working.delete(threadId)) return;
    if (this.working.size === 0) this.disarm();
    if (status === "needs_input" || status === "idle") this.settle(threadId);
    else this.clear(threadId); // exited, dormant, done, failed: nothing on screen to show
  }

  /** After a turn: look for the done line a couple of times, then give up (clear a stale spinner). */
  private settle(threadId: string): void {
    this.cancelSettle(threadId);
    const delays = this.deps.settleDelaysMs ?? [300, 1200];
    const timers = delays.map((ms, i) =>
      setTimeout(() => {
        void this.sample(threadId, "done").then((found) => {
          if (found || i === delays.length - 1) this.cancelSettle(threadId);
          if (!found && this.current.get(threadId)?.state === "working") this.clear(threadId);
        });
      }, ms),
    );
    for (const t of timers) (t as { unref?: () => void }).unref?.();
    this.settling.set(threadId, timers);
  }

  private cancelSettle(threadId: string): void {
    for (const t of this.settling.get(threadId) ?? []) clearTimeout(t);
    this.settling.delete(threadId);
  }

  /** Capture and publish when it changed. `want`: which state counts. Returns whether a line was found. */
  private async sample(threadId: string, want: ThreadActivity["state"]): Promise<boolean> {
    if (this.stopped) return false;
    const thread = this.deps.store.getThread(threadId);
    if (!thread?.tmuxPaneId || thread.unmanaged) return false;
    let capture: string;
    try {
      capture = await this.deps.tmux.capturePane(thread.tmuxPaneId);
    } catch {
      return false; // pane gone; the pane monitor handles status
    }
    return this.apply(threadId, want, capture);
  }

  private apply(threadId: string, want: ThreadActivity["state"], capture: string): boolean {
    if (this.stopped) return false;
    // The status may have moved on while capture-pane ran.
    if (want === "working" && !this.working.has(threadId)) return false;
    const thread = this.deps.store.getThread(threadId);
    if (!thread || thread.agent) return false;
    const parsed = parseActivity(capture);
    if (want === "working" && this.looksOver(threadId, capture, parsed)) this.deps.onTurnOver?.(threadId);
    if (!parsed || parsed.state !== want) return false;
    this.publish(thread, parsed);
    return true;
  }

  /** Claude is at its prompt, and that is no pause in a reply (which may show no working line while text streams). */
  private looksOver(threadId: string, capture: string, parsed: ParsedActivity | undefined): boolean {
    const before = this.atRest.get(threadId);
    this.atRest.delete(threadId);
    if (parsed?.state === "working") return false;
    const screen = classifyScreen(capture);
    if (screen !== "ready" && screen !== "input_pending") return false;
    // One of its agents is on screen, or the keys are in their list, which hides "esc to interrupt".
    const list = agentList(capture);
    if (list && (list.shown === "agent" || list.at)) return false;
    // Stopped before it wrote anything, Claude Code takes the prompt back without a word.
    if (showsTurnEnd(capture) || this.unanswered.has(threadId)) return true;
    if (screen === "input_pending") return false;
    this.atRest.set(threadId, capture);
    return before === capture;
  }

  private publish(thread: Thread, p: ParsedActivity): void {
    const now = this.deps.clock.now();
    const prev = this.current.get(thread.id);
    const alike =
      prev !== undefined &&
      prev.state === p.state &&
      prev.verb === p.verb &&
      prev.tokens === p.tokens &&
      prev.tokensDirection === p.tokensDirection;
    if (alike && prev.elapsedSec === p.elapsedSec) return;
    const activity: ThreadActivity = {
      threadId: thread.id,
      state: p.state,
      verb: p.verb,
      glyph: p.glyph,
      ...(p.elapsedSec !== undefined ? { elapsedSec: p.elapsedSec } : {}),
      ...(p.elapsedSec !== undefined && p.state === "working" ? { startedAt: now - p.elapsedSec * 1000 } : {}),
      ...(p.tokens !== undefined ? { tokens: p.tokens } : {}),
      ...(p.tokensDirection !== undefined ? { tokensDirection: p.tokensDirection } : {}),
      text: p.text,
      updatedAt: now,
    };
    // Keep the turn's start stable while the timer runs (no jitter from capture timing).
    let sameTurn = false;
    if (prev?.state === "working" && activity.state === "working" && prev.startedAt !== undefined) {
      if (activity.startedAt !== undefined && Math.abs(activity.startedAt - prev.startedAt) < 2000) {
        activity.startedAt = prev.startedAt;
        sameTurn = true;
      }
    }
    this.current.set(thread.id, activity);
    // Only time passed: clients count from `startedAt` themselves. Snapshots still get the latest.
    if (alike && sameTurn) return;
    this.deps.bus.publish("thread.activity", { threadId: thread.id, activity }, thread.id);
  }

  private clear(threadId: string): void {
    if (!this.current.delete(threadId)) return;
    this.deps.bus.publish("thread.activity", { threadId }, threadId);
  }

  /** Its agent was stopped for another one: its last line says nothing of that, and its window is not read any more. */
  handedOver(threadId: string): void {
    this.forget(threadId, true);
  }

  private forget(threadId: string, publish: boolean): void {
    this.working.delete(threadId);
    this.unanswered.delete(threadId);
    this.atRest.delete(threadId);
    this.cancelSettle(threadId);
    if (publish) this.clear(threadId);
    else this.current.delete(threadId);
    if (this.working.size === 0) this.disarm();
  }

  private arm(): void {
    const every = this.deps.intervalMs ?? 1000;
    if (this.stopped || every <= 0 || this.timer || this.working.size === 0) return;
    this.timer = setInterval(() => void this.tick(), every);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
