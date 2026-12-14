/**
 * "Open elsewhere" detection and take over.
 *
 * A thread's claude session may also be open in a terminal outside ccx's tmux (Warp, iTerm, VS Code...): someone
 * ran `claude --resume <id>` there, or the session was started there in the first place (unmanaged threads). Two
 * processes on one session both append to its transcript, so the app shows it (Thread.openElsewhere) and offers
 * "Take over": end exactly those outside processes, then resume the session in ccx's window.
 *
 * Detection (every `intervalMs`, default 10 s, plus a debounced pass after SessionStart / SessionEnd hooks):
 * - the process table (`ps`, two cheap calls) gives every claude CLI process with its parent chain, tty and argv;
 * - a process whose parent chain reaches a ccx thread window's pane runs inside ccx (that thread's window);
 *   anything else is "elsewhere", and the terminal app is read off the parent chain;
 * - a process belongs to a thread when its argv names one of the thread's sessions (`--resume`, `-r`,
 *   `--session-id`) or when its hooks reported that pid for one of them (HOOK_HEADERS.claudePid, notePid).
 * `duplicate`: the session is open twice at once (ccx's window and outside, or two outside terminals).
 *
 * Take over kills only pids that are still the same claude process seen by detection (same argv), SIGTERM first,
 * SIGKILL after a grace period, and waits for them to exit before resuming.
 */
import type { OpenElsewhere, Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { BusEvent, Clock, EventBus, Store, TmuxAdapter, Unsubscribe } from "../interfaces";
import { isThreadWindow } from "../tmux/adapter";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** `ttys003`; absent for `??`. */
  tty?: string;
  /** Accounting name (`claude`, `2.1.346` for the native build, `node`, `zsh`). */
  comm: string;
  args: string;
}

export interface ProcessLister {
  list(): Promise<ProcessInfo[]>;
}

/** Sends signals; `alive` is `kill(pid, 0)`. Injectable so tests never signal processes they did not start. */
export interface ProcessKiller {
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): void;
  alive(pid: number): boolean;
}

export const systemKiller: ProcessKiller = {
  signal(pid, sig) {
    process.kill(pid, sig);
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

async function run(argv: string[]): Promise<string> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return out;
}

/** Parse `ps -axo pid=,ppid=,tty=,args=` and `ps -axo pid=,ucomm=` (two calls: both columns may contain spaces). */
export function parsePs(argsOut: string, commOut: string): ProcessInfo[] {
  const comm = new Map<number, string>();
  for (const line of commOut.split("\n")) {
    const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
    if (m) comm.set(Number(m[1]), m[2] as string);
  }
  const out: ProcessInfo[] = [];
  for (const line of argsOut.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const tty = m[3] as string;
    out.push({
      pid,
      ppid: Number(m[2]),
      ...(tty !== "??" && tty !== "-" ? { tty } : {}),
      comm: comm.get(pid) ?? "",
      args: m[4] as string,
    });
  }
  return out;
}

export const systemProcessLister: ProcessLister = {
  async list() {
    const [args, comm] = await Promise.all([
      run(["ps", "-axo", "pid=,ppid=,tty=,args="]),
      run(["ps", "-axo", "pid=,ucomm="]),
    ]);
    return parsePs(args, comm);
  },
};

/** A Claude Code CLI process (not the desktop app, not a helper). */
export function isClaudeCli(p: Pick<ProcessInfo, "comm" | "args">): boolean {
  const first = p.args.split(/\s+/)[0] ?? "";
  const second = p.args.split(/\s+/)[1] ?? "";
  const named =
    p.comm === "claude" ||
    /^\d+\.\d+\.\d+$/.test(p.comm) || // native installer: the binary is named by its version
    /(^|\/)claude$/.test(first) ||
    (p.comm === "node" && (/(^|\/)claude$/.test(second) || second.includes("@anthropic-ai/claude-code")));
  if (!named) return false;
  if (first.includes(".app/")) return false; // Claude.app and its helpers
  return !/\b(bg-spare|bg-pty-host|daemon run|mcp serve)\b/.test(p.args);
}

const SID_FLAGS = new Set(["--resume", "-r", "--session-id"]);

/** Session ids named on a claude command line (`--resume <id>`, `-r <id>`, `--session-id <id>`, `--resume=<id>`). */
export function sessionIdsInArgs(args: string): string[] {
  const words = args.split(/\s+/);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    const eq = /^(--resume|--session-id)=(.+)$/.exec(w);
    if (eq) out.push(eq[2] as string);
    else if (SID_FLAGS.has(w) && words[i + 1] && !(words[i + 1] as string).startsWith("-")) {
      out.push(words[i + 1] as string);
    }
  }
  return out;
}

const APP_NAMES: [RegExp, string][] = [
  [/Warp/i, "Warp"],
  [/iTerm/i, "iTerm"],
  [/^Terminal$/, "Terminal"],
  [/Visual Studio Code|^Code( Helper)?/i, "VS Code"],
  [/Cursor/i, "Cursor"],
  [/Ghostty/i, "Ghostty"],
  [/kitty/i, "kitty"],
  [/Alacritty/i, "Alacritty"],
  [/WezTerm/i, "WezTerm"],
  [/^Zed/i, "Zed"],
];

/** Terminal app of a process, from its parent chain (first `.app` bundle, tmux, or sshd). */
export function appOf(pid: number, byPid: ReadonlyMap<number, ProcessInfo>): string | undefined {
  let cur = byPid.get(pid);
  for (let hops = 0; cur && hops < 64; hops++) {
    const bundle = /\/([^/]+)\.app\//.exec(cur.args)?.[1];
    if (bundle) {
      for (const [re, name] of APP_NAMES) if (re.test(bundle)) return name;
      return bundle;
    }
    const exe = (cur.args.split(/\s+/)[0] ?? "").split("/").pop() ?? "";
    if (/^tmux/.test(exe) || cur.comm === "tmux") return "tmux";
    if (exe === "sshd" || cur.comm === "sshd") return "SSH";
    for (const [re, name] of APP_NAMES)
      if (re.test(cur.comm) && !/^(zsh|bash|sh|fish|login)$/.test(cur.comm)) return name;
    if (cur.ppid <= 1 || cur.ppid === cur.pid) break;
    cur = byPid.get(cur.ppid);
  }
  return undefined;
}

/** Pane pid → thread window name, for windows ccx made. */
export type PaneOwners = ReadonlyMap<number, string>;

/** The thread window whose pane is an ancestor of `pid` (or `pid` itself), if any. */
export function ccxWindowOf(
  pid: number,
  byPid: ReadonlyMap<number, ProcessInfo>,
  panes: PaneOwners,
): string | undefined {
  let cur: number | undefined = pid;
  for (let hops = 0; cur !== undefined && cur > 1 && hops < 64; hops++) {
    const win = panes.get(cur);
    if (win !== undefined) return win;
    const next: number | undefined = byPid.get(cur)?.ppid;
    if (next === cur) break;
    cur = next;
  }
  return undefined;
}

export interface DetectInput {
  threads: readonly Thread[];
  processes: readonly ProcessInfo[];
  panes: PaneOwners;
  /** pid → session id reported by that process's hooks. */
  hookPids: ReadonlyMap<number, string>;
  now: number;
  /** Previous values (keeps `since`). */
  previous?: ReadonlyMap<string, OpenElsewhere>;
}

/** threadId → OpenElsewhere for every thread whose session is open outside ccx. Pure. */
export function detectElsewhere(input: DetectInput): Map<string, OpenElsewhere> {
  const byPid = new Map(input.processes.map((p) => [p.pid, p] as const));
  const sessionThread = new Map<string, Thread>();
  for (const t of input.threads) for (const sid of t.sessionIds) sessionThread.set(sid, t);
  for (const t of input.threads) if (t.activeSessionId) sessionThread.set(t.activeSessionId, t);

  const outside = new Map<string, { pid: number; sid: string; p: ProcessInfo }[]>();
  /** threadId → session ids a claude inside its own ccx window runs (by argv or hooks); "" = unknown session. */
  const inCcx = new Map<string, Set<string>>();
  for (const p of input.processes) {
    if (!isClaudeCli(p)) continue;
    const sids = new Set(sessionIdsInArgs(p.args));
    const hooked = input.hookPids.get(p.pid);
    if (hooked) sids.add(hooked);
    const window = ccxWindowOf(p.pid, byPid, input.panes);
    if (window !== undefined) {
      const owner = input.threads.find((t) => t.tmuxWindow === window);
      if (owner) {
        const set = inCcx.get(owner.id) ?? new Set<string>();
        if (sids.size === 0) set.add("");
        for (const s of sids) set.add(s);
        inCcx.set(owner.id, set);
        continue;
      }
    }
    for (const sid of sids) {
      const t = sessionThread.get(sid);
      if (!t) continue;
      const list = outside.get(t.id) ?? [];
      if (!list.some((e) => e.pid === p.pid)) list.push({ pid: p.pid, sid, p });
      outside.set(t.id, list);
    }
  }

  const out = new Map<string, OpenElsewhere>();
  for (const [threadId, list] of outside) {
    const t = input.threads.find((x) => x.id === threadId);
    if (!t) continue;
    // Prefer the process running the active session.
    list.sort((a, b) => Number(b.sid === t.activeSessionId) - Number(a.sid === t.activeSessionId) || a.pid - b.pid);
    const first = list[0];
    if (!first) continue;
    const mine = inCcx.get(threadId);
    // ccx's own window runs the same session (or a claude of the thread's active session with no id on its argv).
    const alsoInCcx =
      !t.unmanaged && mine !== undefined && (mine.has(first.sid) || (first.sid === t.activeSessionId && mine.has("")));
    const prev = input.previous?.get(threadId);
    const app = appOf(first.pid, byPid);
    out.set(threadId, {
      pid: first.pid,
      pids: list.map((e) => e.pid),
      sessionId: first.sid,
      ...(first.p.tty ? { tty: first.p.tty } : {}),
      ...(app ? { app } : {}),
      duplicate: alsoInCcx || list.filter((e) => e.sid === first.sid).length > 1,
      since: prev && prev.sessionId === first.sid ? prev.since : input.now,
    });
  }
  return out;
}

export interface ElsewhereDeps {
  store: Pick<Store, "listThreads" | "getThread" | "updateThread">;
  bus: Pick<EventBus, "publish" | "subscribe">;
  tmux: Pick<TmuxAdapter, "listWindows" | "serverRunning">;
  clock: Clock;
  processes?: ProcessLister;
  killer?: ProcessKiller;
  /** Resume after a take over: openThread for managed threads, adoptThread for unmanaged ones. */
  threads: {
    openThread(threadId: string): Promise<void>;
    adoptThread?(threadId: string, opts?: { force?: boolean; skipQuietCheck?: boolean }): Promise<Thread>;
  };
  /** Periodic scan; default 10 000 ms; 0 disables the timer (call scan()). */
  intervalMs?: number;
  /** Debounce of hook-triggered scans; default 500 ms. */
  debounceMs?: number;
  /** SIGTERM → SIGKILL grace; default 3000 ms. */
  killGraceMs?: number;
  log?: (message: string, err?: unknown) => void;
}

const MAX_HOOK_PIDS = 512;

export class ElsewhereTracker {
  private readonly hookPids = new Map<number, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private unsubscribe: Unsubscribe | undefined;
  private stopped = false;

  constructor(private readonly deps: ElsewhereDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.bus.subscribe((e: BusEvent) => {
      if (e.type === "session.started" || (e.type === "session.updated" && e.payload.session.endedAt)) this.poke();
    });
    const every = this.deps.intervalMs ?? 10_000;
    if (every > 0 && !this.timer) {
      this.timer = setInterval(() => void this.scan(), every);
      (this.timer as { unref?: () => void }).unref?.();
    }
    void this.scan();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = undefined;
    this.debounce = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Hook ingest: the claude process `pid` runs `sessionId` (X-Ccx-Claude-Pid). */
  notePid(pid: number, sessionId: string): void {
    if (this.hookPids.get(pid) === sessionId) return;
    this.hookPids.delete(pid);
    this.hookPids.set(pid, sessionId);
    while (this.hookPids.size > MAX_HOOK_PIDS) {
      const oldest = this.hookPids.keys().next().value;
      if (oldest === undefined) break;
      this.hookPids.delete(oldest);
    }
  }

  /** A scan soon (debounced). */
  poke(): void {
    if (this.stopped) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.scan();
    }, this.deps.debounceMs ?? 500);
    (this.debounce as { unref?: () => void }).unref?.();
  }

  /** One detection pass; publishes thread.updated where openElsewhere changed. Serialised; never throws. */
  scan(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.scanOnce()
      .catch((err) => this.deps.log?.("open-elsewhere scan failed", err))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async detect(): Promise<{ found: Map<string, OpenElsewhere>; threads: Thread[]; processes: ProcessInfo[] }> {
    const threads = this.deps.store.listThreads().filter((t) => t.sessionIds.length > 0 || t.activeSessionId);
    if (threads.length === 0) return { found: new Map(), threads, processes: [] };
    const processes = await (this.deps.processes ?? systemProcessLister).list();
    const panes = new Map<number, string>();
    if (await this.deps.tmux.serverRunning().catch(() => false)) {
      for (const w of await this.deps.tmux.listWindows()) {
        if (isThreadWindow(w) && w.panePid !== undefined) panes.set(w.panePid, w.name);
      }
    }
    // Forget hook pids whose process is gone.
    const live = new Set(processes.map((p) => p.pid));
    for (const pid of [...this.hookPids.keys()]) if (!live.has(pid)) this.hookPids.delete(pid);
    const previous = new Map(
      threads.filter((t) => t.openElsewhere).map((t) => [t.id, t.openElsewhere as OpenElsewhere] as const),
    );
    const found = detectElsewhere({
      threads,
      processes,
      panes,
      hookPids: this.hookPids,
      now: this.deps.clock.now(),
      previous,
    });
    return { found, threads, processes };
  }

  private async scanOnce(): Promise<void> {
    const { found } = await this.detect();
    if (this.stopped) return;
    // Every thread that has (or had) a value: set, change or clear.
    for (const t of this.deps.store.listThreads()) {
      const next = found.get(t.id);
      if (sameElsewhere(t.openElsewhere, next)) continue;
      const current = this.deps.store.getThread(t.id);
      if (!current) continue;
      const updated = this.deps.store.updateThread(t.id, { openElsewhere: next ?? null });
      this.deps.bus.publish("thread.updated", { thread: updated }, t.id);
    }
  }

  /**
   * POST /v1/threads/:id/takeover: end the outside claude process(es) of this thread's session, then resume the
   * session in ccx. Throws CcxError("conflict") when it is not open elsewhere.
   */
  async takeover(threadId: string): Promise<{ killedPids: number[]; thread: Thread }> {
    const before = this.deps.store.getThread(threadId);
    if (!before) throw new CcxError("not_found", `thread ${threadId} not found`);
    const { found, processes } = await this.detect();
    const away = found.get(threadId);
    if (!away) {
      if (before.openElsewhere) {
        const cleared = this.deps.store.updateThread(threadId, { openElsewhere: null });
        this.deps.bus.publish("thread.updated", { thread: cleared }, threadId);
      }
      throw new CcxError("conflict", `the session of ${threadId} is not open outside ccx`);
    }
    const byPid = new Map(processes.map((p) => [p.pid, p] as const));
    const killer = this.deps.killer ?? systemKiller;
    const targets = away.pids.filter((pid) => byPid.has(pid));
    // Re-check right before signalling: the pid must still be the same claude process (no pid reuse).
    const again = new Map((await (this.deps.processes ?? systemProcessLister).list()).map((p) => [p.pid, p] as const));
    const killed: number[] = [];
    for (const pid of targets) {
      const seen = byPid.get(pid);
      const now = again.get(pid);
      if (!seen || !now || now.args !== seen.args || !isClaudeCli(now)) continue;
      try {
        killer.signal(pid, "SIGTERM");
        killed.push(pid);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
    await this.waitGone(killed, killer);
    for (const pid of killed) this.hookPids.delete(pid);

    const current = this.deps.store.getThread(threadId) ?? before;
    const cleared = this.deps.store.updateThread(threadId, { openElsewhere: null });
    this.deps.bus.publish("thread.updated", { thread: cleared }, threadId);
    if (current.unmanaged) {
      if (!this.deps.threads.adoptThread) throw new CcxError("not_implemented", "adopt");
      // We just ended the writer: neither the process check nor the recent-write check applies.
      await this.deps.threads.adoptThread(threadId, { force: true, skipQuietCheck: true });
    } else {
      await this.deps.threads.openThread(threadId);
    }
    const thread = this.deps.store.getThread(threadId) ?? cleared;
    return { killedPids: killed, thread };
  }

  private async waitGone(pids: number[], killer: ProcessKiller): Promise<void> {
    const grace = this.deps.killGraceMs ?? 3000;
    const deadline = Date.now() + grace;
    let left = pids.filter((p) => killer.alive(p));
    while (left.length > 0 && Date.now() < deadline) {
      await Bun.sleep(50);
      left = left.filter((p) => killer.alive(p));
    }
    for (const pid of left) {
      try {
        killer.signal(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    const hard = Date.now() + 2000;
    while (left.some((p) => killer.alive(p)) && Date.now() < hard) await Bun.sleep(50);
    const stuck = left.filter((p) => killer.alive(p));
    if (stuck.length > 0) throw new CcxError("conflict", `claude (pid ${stuck.join(", ")}) did not exit`);
  }
}

function sameElsewhere(a: OpenElsewhere | undefined, b: OpenElsewhere | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.pid === b.pid &&
    a.sessionId === b.sessionId &&
    a.duplicate === b.duplicate &&
    a.app === b.app &&
    a.tty === b.tty &&
    a.since === b.since &&
    a.pids.join(",") === b.pids.join(",")
  );
}
