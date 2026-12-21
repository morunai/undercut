/**
 * Recovery while the daemon runs (QA P1 #11). ccx's private tmux server can die while the daemon stays up (`tmux
 * kill-server`, a crash, an OOM kill): every window and the processes in them are gone. Waiting for the next daemon
 * restart left pinned conversations "Exited" until then.
 *
 * The watchdog looks about once a second whether the server it knows still runs and owns its socket (no program is
 * started for that), and asks tmux for its server pid when that is not certain. The server is lost when no server
 * answers any more, or when another pid answers (something started a fresh server in between). Then it runs the same
 * reconciliation as start-up (lazy placeholders for every thread, D29), starts the pinned threads and the ones that
 * were in the middle of a turn right away (one at a time), and publishes a `recovery` event saying what stopped and
 * which conversations can be resumed. The state "before" is what the store said on the last tick the server was alive
 * (hooks arriving as claude dies, e.g. SessionEnd, must not erase what was running).
 */
import type { RecoveryInfo, RecoveryResumable, RecoveryStopped, Thread } from "@ccx/protocol";
import type { Clock, RecoveryReport, Store } from "../interfaces";

export interface WatchdogDeps {
  tmux: {
    serverPid(): Promise<number | undefined>;
    /** true when server `pid` certainly still answers; false = ask serverPid() (tmux/feed.ts). */
    stillServing?(pid: number): boolean;
  };
  store: Pick<Store, "listThreads" | "getThread">;
  /** Run the reconciliation; `eager` threads start at once besides pinned ones. */
  recover(eager: (thread: Thread) => boolean): Promise<RecoveryReport>;
  /** A recovery finished: remember it (snapshots) and publish `recovery`. */
  onRecovered(info: RecoveryInfo): void;
  clock: Clock;
  /** Default 1000 ms; 0 disables the timer (call check()). */
  intervalMs?: number;
  log?: (message: string, err?: unknown) => void;
}

const STOPPED_STATUSES = new Set(["dormant", "exited", "failed"]);
const WORKING_STATUSES = new Set(["working", "needs_input"]);

/** What was running in a thread's tab (by its last known state), or undefined when nothing was. */
function processesOf(t: Thread): RecoveryStopped["processes"] | undefined {
  if (t.unmanaged || STOPPED_STATUSES.has(t.status)) return undefined;
  if (t.kind === "terminal") return t.claudeRunning ? ["shell", "claude"] : ["shell"];
  return ["claude"];
}

/** RecoveryInfo from the threads as they were before (`before`) and what the reconciliation did. */
export function summarizeRecovery(
  reason: RecoveryInfo["reason"],
  at: number,
  before: readonly Thread[],
  report: RecoveryReport,
  current: (id: string) => Thread | undefined,
): RecoveryInfo {
  const recreated = new Set(report.windowsRecreated);
  const resumed = new Set(report.resumed);
  const unverified = new Set(report.resumeUnverified ?? []);
  const stopped: RecoveryStopped[] = [];
  const resumable: RecoveryResumable[] = [];
  for (const t of before) {
    if (!recreated.has(t.id)) continue;
    const processes = processesOf(t);
    if (processes) {
      stopped.push({
        threadId: t.id,
        title: t.title,
        processes,
        ...(WORKING_STATUSES.has(t.status) ? { wasWorking: true } : {}),
      });
    }
    const now = current(t.id) ?? t;
    if (now.activeSessionId && now.resumable) {
      resumable.push({
        threadId: t.id,
        title: t.title,
        sessionId: now.activeSessionId,
        resumed: resumed.has(t.id),
        ...(unverified.has(t.id) ? { attempted: true } : {}),
      });
    }
  }
  return {
    reason,
    at,
    stopped,
    resumable,
    windowsRecreated: report.windowsRecreated.length,
    agentsInterrupted: report.agentsInterrupted,
  };
}

export class TmuxWatchdog {
  private pid: number | undefined;
  private before: Thread[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: WatchdogDeps) {}

  /** Start watching the server that answers now (start-up recovery already ran). */
  async start(): Promise<void> {
    this.stopped = false;
    this.pid = await this.deps.tmux.serverPid().catch(() => undefined);
    this.before = this.managed();
    const every = this.deps.intervalMs ?? 1000;
    if (every > 0 && !this.timer) {
      this.timer = setInterval(() => void this.check(), every);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** One tick (serialised). Resolves with the recovery it ran, if any. Never throws. */
  check(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.tick()
      .catch((err) => this.deps.log?.("tmux watchdog failed", err))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private managed(): Thread[] {
    return this.deps.store.listThreads().filter((t) => !t.unmanaged && t.tmuxWindow);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const { tmux } = this.deps;
    const pid = this.pid !== undefined && tmux.stillServing?.(this.pid) ? this.pid : await tmux.serverPid();
    const lost = this.pid !== undefined && pid !== this.pid;
    if (!lost) {
      // Up and unchanged (or it was never up: nothing ran in it). Remember the state for a loss on a later tick.
      if (pid !== undefined) this.before = this.managed();
      this.pid = pid;
      return;
    }
    const before = this.before;
    if (before.length === 0) {
      this.pid = pid;
      return;
    }
    const working = new Set(before.filter((t) => WORKING_STATUSES.has(t.status)).map((t) => t.id));
    this.deps.log?.(`tmux server ${this.pid} is gone${pid ? ` (now ${pid})` : ""}: restoring ${before.length} windows`);
    let report: RecoveryReport;
    try {
      report = await this.deps.recover((t) => working.has(t.id));
    } finally {
      // Whatever happened, watch the server that answers now (no retry storm; opening a tab recreates its window).
      this.pid = await this.deps.tmux.serverPid().catch(() => undefined);
    }
    this.before = this.managed();
    const info = summarizeRecovery("tmux_lost", this.deps.clock.now(), before, report, (id) =>
      this.deps.store.getThread(id),
    );
    this.deps.onRecovered(info);
  }
}
