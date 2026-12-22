/**
 * "Open elsewhere" detection and take over.
 *
 * A thread's claude session may also be open in a terminal outside ccx's tmux (Warp, iTerm, VS Code...): someone
 * ran `claude --resume <id>` there, or the session was started there in the first place (unmanaged threads). Two
 * processes on one session both append to its transcript, so the app shows it (Thread.openElsewhere) and offers
 * "Take over": end exactly those outside processes, then resume the session in ccx's window.
 *
 * Detection (every `intervalMs`, default 10 s, plus a debounced pass after SessionStart / SessionEnd hooks):
 * - the process table (system/processes.ts, else two `ps` calls) gives every claude CLI process with its parent chain, tty and argv;
 * - a process whose parent chain reaches a ccx thread window's pane runs inside ccx (that thread's window);
 *   anything else is "elsewhere", and the terminal app is read off the parent chain;
 * - a process belongs to a thread when it *writes* one of the thread's sessions: the session its hooks reported
 *   for that pid (HOOK_HEADERS.claudePid, notePid) is authoritative; otherwise its argv (`--resume`, `-r`,
 *   `--session-id`), where `--resume A --fork-session [--session-id B]` writes B (or a new session), never A.
 * `duplicate`: the session is open twice at once (ccx's window and outside, or two outside terminals).
 *
 * Take over ends only the processes the user confirmed (pid + start time, Thread.openElsewhere.processes); a
 * changed set is a 409. Before every signal (SIGTERM, and SIGKILL after the grace period) the pid is checked
 * again to still be that process (same start time and argv). The destination must be able to resume the session
 * before anything is signalled.
 */
import type { OpenElsewhere, ProcessIdentity, Thread } from "@ccx/protocol";
import { letOthersRun } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent, Clock, EventBus, Store, TmuxAdapter, Unsubscribe } from "../interfaces";
import { type ProcessEntry, type ProcessReader, processReader } from "../system/processes";
import { isThreadWindow } from "../tmux/adapter";
import { KeyedLock } from "./lock";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** `ttys003`; absent for `??`. */
  tty?: string;
  /** Accounting name (`claude`, `2.1.346` for the native build, `node`, `zsh`). */
  comm: string;
  args: string;
  /** Start time as `ps -o lstart` prints it: with the pid, the process identity (pid reuse). */
  started?: string;
}

export interface ProcessLister {
  list(): Promise<ProcessInfo[]>;
  /** Only these pids (a cheap `ps -p`); absent → list() filtered. Missing pids are simply not in the result. */
  listPids?(pids: readonly number[]): Promise<ProcessInfo[]>;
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

/** ps deadline: a hung listing is a failed one (callers treat it as "unknown", never as "no processes"). */
const PS_TIMEOUT_MS = 5_000;

/**
 * Run ps; throws when it cannot run, times out, or fails. `missingOk`: `ps -p` exits 1 when a listed pid is gone,
 * which is an answer (that pid is simply absent), not a failure.
 */
async function run(argv: string[], missingOk = false): Promise<string> {
  // LC_ALL=C: `lstart` in its fixed English form.
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    env: { ...process.env, LC_ALL: "C" },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, PS_TIMEOUT_MS);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (timedOut) throw new Error(`${argv[0]} did not answer within ${PS_TIMEOUT_MS / 1000}s`);
    if (code !== 0 && !(missingOk && code === 1)) throw new Error(`${argv[0]} failed (exit ${code})`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/** `ps -o lstart`: `Tue Dec 15 01:23:45 2026` (fixed five words). */
const LSTART = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

/**
 * Parse `ps -axo pid=,ppid=,tty=,args=` and `ps -axo pid=,lstart=,ucomm=` (two calls: args and ucomm may both
 * contain spaces). The second listing may also be the older `pid=,ucomm=` form (no start times).
 */
export function parsePs(argsOut: string, commOut: string): ProcessInfo[] {
  const comm = new Map<number, string>();
  const started = new Map<number, string>();
  for (const line of commOut.split("\n")) {
    const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const rest = m[2] as string;
    const lm = LSTART.exec(rest);
    if (lm) {
      started.set(pid, (lm[1] as string).replace(/\s+/g, " "));
      comm.set(pid, lm[2] as string);
    } else comm.set(pid, rest);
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
      ...(started.has(pid) ? { started: started.get(pid) as string } : {}),
    });
  }
  return out;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A start time as parsePs reads it from `ps -o lstart` (local time): one form, whichever listing saw the process. */
export function lstart(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()} ${time} ${d.getFullYear()}`;
}

/** Names a claude that runs as another user has, whose command line only `ps` (setuid root) can read. */
const MAYBE_CLAUDE = /^(claude|node|\d+\.\d+\.\d+)$/;

/**
 * What does not change about the Mac's other programs (hundreds, the same for days), kept between scans. Their command
 * line is one such thing, but never that of a claude, of something that may become or run one (interpreters, shells),
 * or of a process that just started: a program may still be replaced by another, or rewrite its command line.
 */
interface Known {
  startedAt: number;
  started: string;
  comm: string;
  args?: string;
}
const SETTLED_SEC = 60;
const MAY_RUN_CLAUDE = /^(claude|node|bun|deno|(ba|da|z|k|tc|c|fi)?sh|\d+\.\d+\.\d+)$/;
let known = new Map<number, Known>();
/**
 * How long a listing may keep everyone else waiting. Reading a command line touches the memory of that process: on a Mac
 * that swaps, those of a thousand processes take half a second.
 */
const STEP_MS = 3;

/**
 * ProcessInfo of kernel entries; `everyone`: all there are, so what is known of others can go. A start time keeps the
 * words it was first given: they identify the process.
 */
async function describe(
  reader: ProcessReader,
  entries: readonly ProcessEntry[],
  everyone: boolean,
): Promise<ProcessInfo[]> {
  const settled = Date.now() / 1000 - SETTLED_SEC;
  const next = new Map<number, Known>();
  const out: ProcessInfo[] = [];
  const unread: number[] = [];
  let since = performance.now();
  for (const p of entries) {
    if (performance.now() - since > STEP_MS) {
      await letOthersRun();
      since = performance.now();
    }
    let k = known.get(p.pid);
    if (k?.startedAt !== p.startedAt || k.comm !== p.comm) {
      k = { startedAt: p.startedAt, started: lstart(p.startedAt), comm: p.comm };
    }
    next.set(p.pid, k);
    let args = k.args ?? reader.args(p.pid);
    if (args === undefined) {
      if (MAYBE_CLAUDE.test(p.comm)) {
        unread.push(p.pid);
        continue;
      }
      args = `(${p.comm})`;
    }
    if (p.startedAt < settled && !MAY_RUN_CLAUDE.test(p.comm) && !isClaudeCli({ comm: p.comm, args })) k.args = args;
    const tty = p.terminal === undefined ? undefined : reader.terminalName(p.terminal);
    out.push({ pid: p.pid, ppid: p.ppid, ...(tty ? { tty } : {}), comm: p.comm, args, started: k.started });
  }
  if (everyone) known = next;
  return unread.length > 0 ? [...out, ...(await psProcessLister.listPids(unread))] : out;
}

export const systemProcessLister: ProcessLister = {
  async list() {
    const reader = processReader();
    return reader ? describe(reader, reader.table().list(), true) : psProcessLister.list();
  },
  async listPids(pids) {
    const reader = processReader();
    if (!reader) return psProcessLister.listPids(pids);
    const table = reader.table();
    return describe(
      reader,
      pids.flatMap((pid) => table.get(pid) ?? []),
      false,
    );
  },
};

/** The same through `ps`. */
export const psProcessLister: Required<ProcessLister> = {
  async list() {
    const [args, comm] = await Promise.all([
      run(["ps", "-axo", "pid=,ppid=,tty=,args="]),
      run(["ps", "-axo", "pid=,lstart=,ucomm="]),
    ]);
    return parsePs(args, comm);
  },
  async listPids(pids) {
    const ids = pids.filter((p) => Number.isInteger(p) && p > 0);
    if (ids.length === 0) return [];
    const list = ids.join(",");
    const [args, comm] = await Promise.all([
      run(["ps", "-o", "pid=,ppid=,tty=,args=", "-p", list], true),
      run(["ps", "-o", "pid=,lstart=,ucomm=", "-p", list], true),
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

/**
 * Sessions a claude command line *writes*: `--resume A` → A; `--session-id B` → B; with `--fork-session` the
 * resumed session is only read (the fork writes B, or a new id), so A is never included.
 */
export function writtenSessionsInArgs(args: string): string[] {
  const words = args.split(/\s+/);
  const fork = words.includes("--fork-session");
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    const eq = /^(--resume|--session-id)=(.+)$/.exec(w);
    const flag = eq ? (eq[1] as string) : SID_FLAGS.has(w) ? w : undefined;
    const value = eq ? (eq[2] as string) : words[i + 1];
    if (!flag || !value || value.startsWith("-")) continue;
    if (fork && flag !== "--session-id") continue;
    out.push(value);
  }
  return out;
}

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
    // Hooks report the session the process actually writes; argv only when there is no hook report.
    const hooked = input.hookPids.get(p.pid);
    const sids = new Set(hooked ? [hooked] : writtenSessionsInArgs(p.args));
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
      processes: list.map((e) => ({ pid: e.pid, started: e.p.started ?? "", sessionId: e.sid })),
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
  /** Resume after a take over: resumeAfterTakeover (else openThread) for managed threads, adoptThread for unmanaged. */
  threads: {
    openThread(threadId: string): Promise<void>;
    adoptThread?(
      threadId: string,
      opts?: { force?: boolean; skipQuietCheck?: boolean; confirm?: readonly ProcessIdentity[] },
    ): Promise<Thread>;
    /** Throws (conflict/unavailable) when the thread cannot resume `sessionId` now; called before any signal. */
    prepareTakeover?(threadId: string, sessionId: string): Promise<void>;
    /** Resume `sessionId` in the thread's window once the outside writers are gone. */
    resumeAfterTakeover?(threadId: string, sessionId: string): Promise<void>;
    /** openElsewhere was set (true) or cleared (false): hold or free the window's lazy placeholder. */
    holdChanged?(threadId: string, held: boolean): void;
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
  /** One take over per thread at a time. */
  private readonly takeovers = new KeyedLock();
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<boolean> | undefined;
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

  /** The session the hooks of `pid` last reported (undefined: none seen, or the process is gone). */
  sessionOfPid(pid: number): string | undefined {
    return this.hookPids.get(pid);
  }

  /** Pids whose hooks last reported `sessionId` (the claude processes running it). */
  pidsOf(sessionId: string): number[] {
    const out: number[] = [];
    for (const [pid, sid] of this.hookPids) if (sid === sessionId) out.push(pid);
    return out;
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

  /**
   * One detection pass; publishes thread.updated where openElsewhere changed. Serialised; never throws. Resolves
   * false when the process list could not be read (nothing changed: unknown is not "closed elsewhere").
   */
  scan(): Promise<boolean> {
    if (this.running) return this.running;
    this.running = this.scanOnce()
      .then(() => true)
      .catch((err) => {
        this.deps.log?.("open-elsewhere scan failed", err);
        return false;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async detect(): Promise<{ found: Map<string, OpenElsewhere>; threads: Thread[]; processes: ProcessInfo[] }> {
    const threads = this.deps.store.listThreads().filter((t) => t.sessionIds.length > 0 || t.activeSessionId);
    if (threads.length === 0) return { found: new Map(), threads, processes: [] };
    const processes = await (this.deps.processes ?? systemProcessLister).list();
    // ps lists at least itself and the daemon: an empty table is a failed read, never "no claude anywhere".
    if (processes.length === 0) throw new Error("the process list came back empty");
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
      if (Boolean(t.openElsewhere) !== Boolean(next)) this.deps.threads.holdChanged?.(t.id, Boolean(next));
    }
  }

  /**
   * POST /v1/threads/:id/takeover: end the outside claude process(es) the user confirmed (pid, start time and the
   * session each writes), then resume the session in ccx. One take over per thread at a time. CcxError("conflict")
   * when it is not open elsewhere, when anything about the confirmed set changed (a process appeared, exited, was
   * replaced, or switched session; openElsewhere is refreshed so clients can ask again), or when the destination
   * cannot resume it: nothing is signalled then. After the processes are gone every writer is detected again; if
   * another one runs the session now, nothing is resumed (409).
   */
  takeover(threadId: string, confirmed: readonly ProcessIdentity[]): Promise<{ killedPids: number[]; thread: Thread }> {
    return this.takeovers.run(threadId, () => this.takeoverLocked(threadId, confirmed));
  }

  private async takeoverLocked(
    threadId: string,
    confirmed: readonly ProcessIdentity[],
  ): Promise<{ killedPids: number[]; thread: Thread }> {
    const before = this.deps.store.getThread(threadId);
    if (!before) throw new CcxError("not_found", `thread ${threadId} not found`);
    if (confirmed.some((p) => !p.sessionId || !p.started)) {
      throw new CcxError(
        "bad_request",
        "every confirmed process needs its start time and session (send openElsewhere.processes as shown)",
      );
    }
    const { found, processes } = await this.detectOrUnknown(before);
    const away = found.get(threadId);
    if (!away) {
      if (before.openElsewhere) this.publishElsewhere(threadId, undefined);
      throw new CcxError("conflict", `the session of ${threadId} is not open outside ccx`);
    }
    const targets = away.processes ?? [];
    const unidentified = targets.filter((p) => !p.started || !p.sessionId).map((p) => p.pid);
    if (unidentified.length > 0) {
      throw new CcxError(
        "conflict",
        `cannot identify claude (pid ${unidentified.join(", ")}) safely (no start time); quit it there instead`,
      );
    }
    if (identities(targets) !== identities(confirmed)) {
      if (!sameElsewhere(before.openElsewhere, away)) this.publishElsewhere(threadId, away);
      throw new CcxError(
        "conflict",
        `the claude processes running this session changed (now pid ${away.pids.join(", ")}): confirm again`,
      );
    }
    // The destination must be able to resume it before anything is ended.
    await this.deps.threads.prepareTakeover?.(threadId, away.sessionId);

    // Right before signalling: every target is still that process, writing the confirmed session (one listing).
    const byPid = new Map(processes.map((p) => [p.pid, p] as const));
    const now = await this.snapshot(targets.map((t) => t.pid)).catch((err: unknown) => {
      throw unknownWriters(before, err);
    });
    const changed = targets.filter((t) => {
      const seen = byPid.get(t.pid);
      return !seen || !this.sameProcess(seen, now.get(t.pid)) || !this.writes(now.get(t.pid), t.sessionId);
    });
    if (changed.length > 0) {
      void this.scan();
      throw new CcxError(
        "conflict",
        `claude (pid ${changed.map((t) => t.pid).join(", ")}) changed since the confirmation: nothing was ended; confirm again`,
      );
    }
    const killer = this.deps.killer ?? systemKiller;
    const killed: ProcessInfo[] = [];
    for (const t of targets) {
      const seen = byPid.get(t.pid) as ProcessInfo;
      try {
        killer.signal(t.pid, "SIGTERM");
        killed.push(seen);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
    await this.waitGone(killed, killer);
    for (const p of killed) this.hookPids.delete(p.pid);

    // Every writer again: a claude that took over the session meanwhile (outside) means no resume here; a check that
    // fails resumes nothing either.
    const after = (await this.detectOrUnknown(before)).found.get(threadId);
    if (after) {
      this.publishElsewhere(threadId, after);
      throw new CcxError(
        "conflict",
        `another claude (pid ${after.pids.join(", ")}) runs this session now; nothing was resumed: confirm again`,
      );
    }
    const current = this.deps.store.getThread(threadId) ?? before;
    const cleared = this.publishElsewhere(threadId, undefined);
    this.deps.threads.holdChanged?.(threadId, false);
    if (current.unmanaged) {
      if (!this.deps.threads.adoptThread) throw new CcxError("not_implemented", "adopt");
      // We just ended the writer: neither the process check nor the recent-write check applies.
      await this.deps.threads.adoptThread(threadId, { force: true, skipQuietCheck: true });
    } else if (this.deps.threads.resumeAfterTakeover) {
      await this.deps.threads.resumeAfterTakeover(threadId, away.sessionId);
    } else {
      await this.deps.threads.openThread(threadId);
    }
    const thread = this.deps.store.getThread(threadId) ?? cleared;
    return { killedPids: killed.map((p) => p.pid), thread };
  }

  /** detect(), with a failed process listing as 409 `writers_unknown` (take over never acts on an unknown). */
  private async detectOrUnknown(thread: Thread): ReturnType<ElsewhereTracker["detect"]> {
    try {
      return await this.detect();
    } catch (err) {
      throw unknownWriters(thread, err);
    }
  }

  /** Set or clear Thread.openElsewhere and publish thread.updated. */
  private publishElsewhere(threadId: string, value: OpenElsewhere | undefined): Thread {
    const updated = this.deps.store.updateThread(threadId, { openElsewhere: value ?? null });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
    return updated;
  }

  /** Only `pids`, in one listing (`ps -p`), never the whole process table. */
  private async snapshot(pids: readonly number[]): Promise<Map<number, ProcessInfo>> {
    const lister = this.deps.processes ?? systemProcessLister;
    const wanted = new Set(pids);
    const list = lister.listPids ? await lister.listPids(pids) : (await lister.list()).filter((p) => wanted.has(p.pid));
    return new Map(list.filter((p) => wanted.has(p.pid)).map((p) => [p.pid, p] as const));
  }

  /** `now` is `seen`: same pid, start time and command line, still claude (no pid reuse, no exec). */
  private sameProcess(seen: ProcessInfo, now: ProcessInfo | undefined): boolean {
    return (
      now !== undefined && now.args === seen.args && (now.started ?? "") === (seen.started ?? "") && isClaudeCli(now)
    );
  }

  /** The process writes `sessionId` now: its hooks' latest report, else its arguments. */
  private writes(p: ProcessInfo | undefined, sessionId: string | undefined): boolean {
    if (!p || !sessionId) return false;
    const hooked = this.hookPids.get(p.pid);
    return hooked ? hooked === sessionId : writtenSessionsInArgs(p.args).includes(sessionId);
  }

  /**
   * Wait for `procs` to exit; SIGKILL what is left after the grace period, each re-verified right before. A pid
   * that is gone, or now another process (another start time: reused), is done. A process with the same start
   * time but another command line is the same process changed under us: a conflict (no resume).
   */
  private async waitGone(procs: ProcessInfo[], killer: ProcessKiller): Promise<void> {
    const grace = this.deps.killGraceMs ?? 3000;
    const left = async (list: ProcessInfo[]): Promise<ProcessInfo[]> => {
      const live = list.filter((p) => killer.alive(p.pid));
      if (live.length === 0) return [];
      const now = await this.snapshot(live.map((p) => p.pid));
      const out: ProcessInfo[] = [];
      for (const p of live) {
        const cur = now.get(p.pid);
        if (!cur || (cur.started ?? "") !== (p.started ?? "")) continue; // exited, or the pid was reused
        if (!this.sameProcess(p, cur)) {
          throw new CcxError("conflict", `claude (pid ${p.pid}) changed while ending; nothing was resumed`);
        }
        out.push(p);
      }
      return out;
    };
    const deadline = Date.now() + grace;
    let rest = await left(procs);
    for (let wait = 50; rest.length > 0 && Date.now() < deadline; wait = Math.min(wait * 2, 250)) {
      await Bun.sleep(wait);
      rest = await left(rest);
    }
    if (rest.length > 0) {
      // Re-verified in one listing right before SIGKILL.
      for (const p of await left(rest)) {
        try {
          killer.signal(p.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    const hard = Date.now() + 2000;
    rest = await left(rest);
    for (let wait = 50; rest.length > 0 && Date.now() < hard; wait = Math.min(wait * 2, 250)) {
      await Bun.sleep(wait);
      rest = await left(rest);
    }
    if (rest.length > 0) {
      throw new CcxError("conflict", `claude (pid ${rest.map((p) => p.pid).join(", ")}) did not exit`);
    }
  }
}

function unknownWriters(thread: Thread, err: unknown): CcxError {
  const why = err instanceof Error ? err.message : String(err);
  return new CcxError(
    "writers_unknown",
    `ccx could not check which claude processes run the session of ${thread.id} (${why}): nothing was ended or ` +
      "started. Try again in a moment",
  );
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
    a.pids.join(",") === b.pids.join(",") &&
    identities(a.processes) === identities(b.processes)
  );
}

/** The confirmed mapping: pid, start time and session of every process (order-free). */
function identities(list: readonly ProcessIdentity[] | undefined): string {
  return (list ?? [])
    .map((p) => `${p.pid}@${p.started}#${p.sessionId ?? ""}`)
    .sort()
    .join(",");
}
