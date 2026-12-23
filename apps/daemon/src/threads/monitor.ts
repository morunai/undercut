/**
 * Pane monitor (ADR 0001 D28, D29): keeps Thread.status in step with what tmux shows, by polling
 * `#{pane_dead}` / `#{pane_dead_status}` / `@ccx_lazy` of the ccx session's windows.
 *
 * - dead pane → `exited` with `exitCode` (claude quit, crashed, or was killed); D21 then interrupts its open
 *   agents through the transcript pipeline's sweep.
 * - lazy placeholder → `dormant`; a window that runs claude again after `dormant`/`exited` → `idle`.
 * - window gone after it was seen (killed by hand) → `exited` (recovery or the next open recreates it).
 * - window / pane ids are refreshed (D27).
 * - a terminal tab whose claude ended without a word (killed: no SessionEnd) → `idle`, no claude running.
 * `done` (user-set, Q8) and unmanaged threads are never touched. Never kills or respawns anything. Windows ccx
 * did not create (a user shell in session `ccx`) and lane shells are ignored.
 *
 * Why polling instead of tmux's `pane-died` hook: the hook would need a token-less way into the daemon
 * (0002 D9). One `list-windows` every 2 s is cheap and also catches windows killed by hand. SessionEnd
 * (hooks) still marks `exited` at once when claude exits cleanly.
 */
import type { LastExit, Thread, ThreadStatus } from "@ccx/protocol";
import type { EventBus, Store, ThreadService, TmuxAdapter, TmuxWindowInfo } from "../interfaces";
import { isThreadWindow } from "../tmux/adapter";
import { type PaneInspector, systemPaneInspector, terminalClaudes } from "./foreground";

export interface PaneMonitorDeps {
  store: Pick<Store, "listThreads" | "getThread" | "updateThread">;
  tmux: Pick<TmuxAdapter, "listWindows" | "serverRunning">;
  threads: Pick<ThreadService, "setStatus">;
  bus: Pick<EventBus, "publish">;
  clock?: { now(): number };
  /** Terminal tabs: the processes on a pane's terminal (threads/foreground.ts). */
  paneInspector?: PaneInspector;
  /** Default 2000 ms; 0 disables the timer (call check() yourself). */
  intervalMs?: number;
  log?: (message: string, err?: unknown) => void;
}

const isLazy = (w: TmuxWindowInfo): boolean =>
  (w as TmuxWindowInfo & { lazy?: boolean }).lazy === true || w.legacyDormant === true;

type Seen = "missing" | "dead" | "lazy" | "running";

export class PaneMonitor {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  /** What the previous pass saw per thread: `running` after `dead`/`lazy`/`missing` means claude (re)started. */
  private readonly seen = new Map<string, Seen>();
  /** Terminal tabs whose claude was there at the last look. */
  private readonly claudes = new Set<string>();

  constructor(private readonly deps: PaneMonitorDeps) {}

  start(): void {
    const every = this.deps.intervalMs ?? 2000;
    if (every <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      if (!this.running) this.running = this.check().finally(() => (this.running = undefined));
    }, every);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** One pass. Errors are logged, never thrown (tmux may be restarting). */
  async check(): Promise<void> {
    try {
      const managed = () => this.deps.store.listThreads().filter((t) => !t.unmanaged && t.tmuxWindow);
      if (managed().length === 0) return;
      // No server at all (e.g. `tmux kill-server`): leave it to recovery / the next open, do not flap.
      if (!(await this.deps.tmux.serverRunning())) return;
      // Only ccx thread windows: a user's shell window in session `ccx` is never looked at (ADR 0003 §2.4).
      const windows = new Map(
        (await this.deps.tmux.listWindows()).filter(isThreadWindow).map((w) => [w.name, w] as const),
      );
      // Read after tmux answered. A thread that changes may change others (events): those after it are read again.
      const threads = managed();
      let changed = false;
      for (const t of threads) {
        const current = changed ? this.deps.store.getThread(t.id) : t;
        if (current && this.apply(current, windows.get(current.tmuxWindow))) changed = true;
      }
      const live = new Set(threads.map((t) => t.id));
      for (const id of this.seen.keys()) if (!live.has(id)) this.seen.delete(id);
      for (const id of this.claudes) if (!live.has(id)) this.claudes.delete(id);
      await this.findDeadClaudes(managed(), windows);
    } catch (err) {
      this.deps.log?.("pane monitor pass failed", err);
    }
  }

  /** From the processes, not the listing: that one stands while the shells stay the same (tmux/feed.ts). */
  private async findDeadClaudes(
    threads: readonly Thread[],
    windows: ReadonlyMap<string, TmuxWindowInfo>,
  ): Promise<void> {
    for (const t of threads) {
      const win = windows.get(t.tmuxWindow);
      if (t.kind !== "terminal" || !t.claudeRunning || !win || win.paneDead || isLazy(win)) continue;
      if (win.panePid === undefined) continue;
      const snap = await (this.deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined);
      if (!snap) continue;
      if (terminalClaudes(snap).length > 0) {
        this.claudes.add(t.id);
        continue;
      }
      // Never seen, and no hook heard from it: a shell that is still about to resume it.
      const seen = this.claudes.delete(t.id) || t.status === "working" || t.status === "needs_input";
      if (seen && this.deps.store.getThread(t.id)?.claudeRunning) claudeGone(this.deps, t.id);
    }
  }

  /** Returns whether anything was written. */
  private apply(thread: Thread, win: TmuxWindowInfo | undefined): boolean {
    let changed = win !== undefined && this.refreshIds(thread, win);
    const now: Seen = !win ? "missing" : win.paneDead ? "dead" : isLazy(win) ? "lazy" : "running";
    const before = this.seen.get(thread.id);
    this.seen.set(thread.id, now);
    if (thread.status === "done") return changed;
    let next: ThreadStatus | undefined;
    // A window that disappeared (killed by hand). Never on first sight: the row is written before its window.
    if (now === "missing") next = before !== undefined && before !== "missing" ? "exited" : undefined;
    else if (now === "dead") next = "exited";
    else if (now === "lazy") next = "dormant";
    // Only a pane seen not running before counts as a restart (SessionEnd may mark `exited` a moment before
    // the pane dies; that must not flap back to idle).
    else if (
      before !== undefined &&
      before !== "running" &&
      (thread.status === "dormant" || thread.status === "exited")
    )
      next = "idle";
    if (next === "exited" && win?.paneDeadStatus !== undefined && thread.exitCode !== win.paneDeadStatus) {
      const updated = this.deps.store.updateThread(thread.id, { exitCode: win.paneDeadStatus });
      this.deps.bus.publish("thread.updated", { thread: updated }, thread.id);
      changed = true;
    }
    // The pane died: a terminal tab's shell, or a claude tab's claude. Recorded once per death.
    if (now === "dead" && before !== "dead") {
      const lastExit = paneExit(thread, win?.paneDeadStatus, this.deps.clock?.now() ?? Date.now(), win?.paneDeadSignal);
      const updated = this.deps.store.updateThread(thread.id, { lastExit });
      this.deps.bus.publish("thread.updated", { thread: updated }, thread.id);
      changed = true;
    }
    if (next && next !== thread.status) {
      this.deps.threads.setStatus(thread.id, next);
      changed = true;
    }
    // A terminal whose shell died took its claude with it.
    if (thread.kind === "terminal" && thread.claudeRunning && (now === "dead" || next === "exited")) {
      const updated = this.deps.store.updateThread(thread.id, { claudeRunning: false });
      this.deps.bus.publish("thread.updated", { thread: updated }, thread.id);
      changed = true;
    }
    return changed;
  }

  private refreshIds(thread: Thread, win: TmuxWindowInfo): boolean {
    const patch: { tmuxWindowId?: string; tmuxPaneId?: string } = {};
    if (win.windowId && win.windowId !== thread.tmuxWindowId) patch.tmuxWindowId = win.windowId;
    if (win.paneId && win.paneId !== thread.tmuxPaneId) patch.tmuxPaneId = win.paneId;
    if (Object.keys(patch).length === 0) return false;
    const updated = this.deps.store.updateThread(thread.id, patch);
    this.deps.bus.publish("thread.updated", { thread: updated }, thread.id);
    return true;
  }
}

/** A terminal tab's claude ended without a SessionEnd: nothing runs there, and its turn is over. */
export function claudeGone(
  deps: {
    store: Pick<Store, "updateThread">;
    bus: Pick<EventBus, "publish">;
    threads: Pick<ThreadService, "setStatus">;
  },
  threadId: string,
): void {
  const thread = deps.store.updateThread(threadId, { claudeRunning: false });
  deps.bus.publish("thread.updated", { thread }, threadId);
  if (thread.status === "working" || thread.status === "needs_input") deps.threads.setStatus(threadId, "idle");
}

/**
 * What a dead pane means: a terminal tab's shell ended, or a claude tab's claude did. A claude tab's SessionEnd
 * reason (set a moment earlier by the hook) is kept.
 */
export function paneExit(thread: Thread, code: number | undefined, at: number, signal?: string): LastExit {
  const what = thread.kind === "terminal" ? "shell" : "claude";
  const reason =
    thread.lastExit?.what === what && at - thread.lastExit.at < 10_000 ? thread.lastExit.reason : undefined;
  return {
    what,
    at,
    ...(code !== undefined ? { code } : {}),
    ...(signal ? { signal } : {}),
    ...(reason ? { reason } : {}),
  };
}
