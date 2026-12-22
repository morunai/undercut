/**
 * "Undercut Helper.app" (apps/macos/Helper/main.c): the process macOS asks about for the daemon and for everything in
 * its tmux server. `ccx setup` installs it once and launchd runs the daemon through it; updates leave it alone, so
 * what the user allowed it (Full Disk Access, a folder) lasts. Absent from source runs and other systems: everything
 * then works as without it.
 */
import { exec as defaultExec, type ExecResult } from "../tmux/exec";

/** What `run` puts into the daemon's environment. */
export const HELPER_ENV = "CCX_HELPER";
export const HELPER_FD_ENV = "CCX_HELPER_FD";
/** Exit code of a helper that could not do its part (main.c FAILED). */
export const HELPER_FAILED = 125;

/**
 * The helper running this daemon, taken out of `env` so that nothing started from here inherits it. `onGone` is
 * called when it ended without stopping the daemon first (killed): launchd then starts another one.
 */
export function takeHelper(env: Record<string, string | undefined>, onGone: () => void): string | undefined {
  const path = env[HELPER_ENV];
  const fd = Number(env[HELPER_FD_ENV]);
  delete env[HELPER_ENV];
  delete env[HELPER_FD_ENV];
  if (!path) return undefined;
  if (Number.isInteger(fd) && fd > 2) {
    // The helper holds the other end and never writes: the stream ends when it does.
    void (async () => {
      for await (const _ of Bun.file(fd).stream()) {
        // nothing is sent
      }
    })()
      .catch(() => {})
      .finally(onGone);
  }
  return path;
}

export interface FullDiskAccessInfo {
  status: "granted" | "denied";
  /** The tmux server belongs to a helper too: false until one started before the helper was installed ends. */
  sessions: boolean;
  helper: string;
}

/** Whether the helper has Full Disk Access; asked again at most every `maxAgeMs`, in the background. */
export class FullDiskAccess {
  private last: FullDiskAccessInfo | undefined;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private running: Promise<void> | undefined;

  constructor(
    private readonly opts: {
      helper: string;
      /** The tmux server's pid; undefined when none runs (the next one belongs to a helper). */
      serverPid: () => Promise<number | undefined>;
      exec?: (argv: readonly string[]) => Promise<ExecResult>;
      now?: () => number;
      maxAgeMs?: number;
    },
  ) {}

  /** The last answer; undefined until there is one. Starts another check when that is old. */
  current(): FullDiskAccessInfo | undefined {
    if ((this.opts.now ?? Date.now)() - this.checkedAt >= (this.opts.maxAgeMs ?? 1000)) void this.refresh();
    return this.last;
  }

  refresh(): Promise<void> {
    this.running ??= this.check()
      .catch(() => {})
      .finally(() => {
        this.checkedAt = (this.opts.now ?? Date.now)();
        this.running = undefined;
      });
    return this.running;
  }

  private async check(): Promise<void> {
    const pid = await this.opts.serverPid();
    const argv = [this.opts.helper, "check", ...(pid === undefined ? [] : [String(pid)])];
    const r = await (this.opts.exec ?? ((a) => defaultExec(a, { timeoutMs: 5000 })))(argv);
    if (r.code !== 0) return;
    const { fullDiskAccess, held } = JSON.parse(r.stdout) as { fullDiskAccess?: string; held?: boolean };
    if (fullDiskAccess !== "granted" && fullDiskAccess !== "denied") return;
    this.last = { status: fullDiskAccess, sessions: pid === undefined || held === true, helper: this.opts.helper };
  }
}
