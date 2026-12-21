/**
 * What the periodic jobs know of tmux (pane monitor, titles, child terminals, open elsewhere, the shell count, the
 * watchdog). Each used to start tmux programs of its own every one to ten seconds, almost always to hear that nothing
 * had changed. They share one listing here, and tmux is asked again only when it may answer something else.
 *
 * Every pane's process is a child of the tmux server, so the server's children, read from the kernel in 0.1 ms
 * (system/processes.ts), show whatever the jobs look for the moment it happens: a program that exited, a window that
 * was opened, killed or respawned, a lazy placeholder that became claude (same process, another command line). While
 * they are the same as before a listing, that listing stands. A listing is not reused
 *
 * - when a pane it calls alive has no process any more: tmux reports the end of a pane only after its terminal closed;
 * - when a window has several panes (split by hand): changing the active one leaves no trace in the processes;
 * - when the daemon released a lazy placeholder since: tmux clears its mark before the process shows anything;
 * - when it is older than MAX_AGE_MS, for what no process shows: a window renamed, or an option set, by hand.
 *
 * Without the process reader every call lists. Whoever acts on a window (open, send, delete) asks tmux itself.
 */
import { statSync } from "node:fs";
import { type ProcessReader, processReader, TICK_MS } from "../system/processes";
import type { CcxTmuxWindowInfo, CliTmux, TmuxOverview } from "./adapter";

/** A little over the ten seconds of the shell count, whose refresh then serves everyone. */
export const MAX_AGE_MS = 11_000;

export interface TmuxFeedDeps {
  tmux: Pick<CliTmux, "overview"> & { panePaths(): Promise<Map<string, string>>; released(): number };
  processes?: () => ProcessReader | undefined;
  now?: () => number;
}

/** The processes in the server's windows. */
interface Children {
  /** Who they are: every pid with its start time, terminal and program. */
  key: string;
  /** pid → command line. */
  args(pid: number): string | undefined;
  has(pid: number | undefined): boolean;
}

interface Listing {
  /** undefined: no server answered. */
  overview: TmuxOverview | undefined;
  /** When it was asked for. */
  at: number;
  /** The server's children right before the listing; undefined when it must not be reused. */
  children: string | undefined;
  /** Placeholders and their command lines: they become the program without a new process, maybe under one name. */
  waiting: ReadonlyMap<number, string | undefined>;
  /** CliTmuxServer.released() when it was asked for. */
  released: number;
  /** The socket the server answered on (a file; replaced when another server takes the name). */
  socket: string | undefined;
}

export class TmuxFeed {
  private last: Listing | undefined;
  private reading: Promise<Listing> | undefined;

  constructor(private readonly deps: TmuxFeedDeps) {}

  /** TmuxAdapter.serverRunning */
  async serverRunning(): Promise<boolean> {
    return (await this.current()) !== undefined;
  }

  /** TmuxAdapter.listWindows */
  async listWindows(): Promise<CcxTmuxWindowInfo[]> {
    return (await this.current())?.windows ?? [];
  }

  /** Live panes on the server, listed now; 0 without a server. */
  async livePanes(): Promise<number> {
    return (await this.refresh()).overview?.livePanes ?? 0;
  }

  /** `#{pane_current_path}` of every window's pane: the folder of its foreground job, as tmux finds it. */
  async panePaths(): Promise<Map<string, string>> {
    const reader = this.reader();
    if (!reader) return this.deps.tmux.panePaths();
    const windows = await this.listWindows();
    const table = reader.table(TICK_MS);
    const out = new Map<string, string>();
    for (const w of windows) {
      if (w.paneDead || !w.paneId || w.panePid === undefined) continue;
      const foreground = table.get(w.panePid)?.tpgid ?? 0;
      const cwd = foreground > 0 ? reader.cwd(foreground) : undefined;
      if (cwd) out.set(w.paneId, cwd);
    }
    return out;
  }

  /**
   * true when the server that answered as `pid` certainly still runs and still owns its socket; nothing is started for
   * it. false = not known, ask tmux.
   */
  stillServing(pid: number): boolean {
    const last = this.last;
    if (!last?.socket || last.overview?.pid !== pid) return false;
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    return socketId(last.overview.socketPath) === last.socket;
  }

  private async current(): Promise<TmuxOverview | undefined> {
    // One under way may have begun before what the caller just did (a new window): used only if it holds below.
    await this.reading?.catch(() => undefined);
    const last = this.last;
    if (
      last?.overview &&
      last.children !== undefined &&
      last.released === this.deps.tmux.released() &&
      this.now() - last.at < MAX_AGE_MS
    ) {
      const now = this.children(last.overview.pid);
      if (now?.key === last.children && [...last.waiting].every(([pid, args]) => now.args(pid) === args)) {
        return last.overview;
      }
    }
    return (await this.refresh()).overview;
  }

  /** List now (joins a listing that is under way). */
  private refresh(): Promise<Listing> {
    this.reading ??= this.list().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private async list(): Promise<Listing> {
    const at = this.now();
    const released = this.deps.tmux.released();
    // Before asking: what changes while tmux answers makes the next look differ, so it is never missed.
    const known = this.last?.overview?.pid;
    const before = known === undefined ? undefined : this.children(known);
    const waited = (this.last?.overview?.windows ?? []).flatMap(placeholder);
    const argsBefore = new Map(waited.map((pid) => [pid, before?.args(pid)] as const));
    const overview = await this.deps.tmux.overview();
    const waiting = (overview?.windows ?? []).flatMap(placeholder);
    const reusable =
      before !== undefined &&
      overview?.pid === known &&
      !overview?.split &&
      overview?.windows.every((w) => w.paneDead || before.has(w.panePid)) &&
      waiting.every((pid) => argsBefore.get(pid) !== undefined);
    this.last = {
      overview,
      at,
      children: reusable ? before.key : undefined,
      waiting: new Map(waiting.map((pid) => [pid, argsBefore.get(pid)] as const)),
      released,
      socket: overview ? socketId(overview.socketPath) : undefined,
    };
    return this.last;
  }

  private children(serverPid: number): Children | undefined {
    const reader = this.reader();
    if (!reader) return undefined;
    const list = reader.childrenOf(serverPid);
    const pids = new Set(list.map((p) => p.pid));
    return {
      key: list.map((p) => `${p.pid}\t${p.startedAt}\t${p.terminal}\t${p.comm}`).join("\n"),
      args: (pid) => (pids.has(pid) ? reader.args(pid) : undefined),
      has: (pid) => pid !== undefined && pids.has(pid),
    };
  }

  private reader(): ProcessReader | undefined {
    return (this.deps.processes ?? processReader)();
  }

  private now(): number {
    return this.deps.now?.() ?? performance.now();
  }
}

/** The process of a window that waits to become its program. */
function placeholder(w: CcxTmuxWindowInfo): number[] {
  return !w.paneDead && (w.lazy || w.legacyDormant) && w.panePid !== undefined ? [w.panePid] : [];
}

function socketId(path: string): string | undefined {
  try {
    const s = statSync(path);
    return `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
}
