/**
 * The Codex servers of the threads (codex/launch.ts), and their end.
 *
 * A server ends with its window, except in the middle of a turn: hung up on, it finishes the turn first, alone, for as
 * long as that takes, and keeps the conversation locked meanwhile. So whatever is left of a window that is gone is
 * ended here, at once when a thread is deleted and by a look every few seconds otherwise. A server that is made to end in
 * a turn leaves the commands it runs behind; they end with it here, as they do when it ends by itself.
 *
 * Only processes of ccx's own are ever signalled. A pid says nothing, it may belong to the user's own Codex by now (the
 * ChatGPT app and editors run app servers too): the command line must name this thread's socket.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { processReader } from "../system/processes";
import { exec } from "../tmux/exec";
import { codexRunDir, codexSocket, serverArgs } from "./launch";

export interface CodexLinksDeps {
  /** Config.home. */
  ccxHome: string;
  /** Default 3000 ms; 0 disables the timer (call sweep() yourself). */
  intervalMs?: number;
  log?: (message: string, err?: unknown) => void;
}

interface Entry {
  pid: number;
  ppid: number;
  pgid: number;
}
type Process = Entry & { args: string };

/** From being hung up on to TERM, to the second TERM (which ends a server in the middle of a turn), and to KILL. */
const TERM_AT = 700;
const TERM_AGAIN_AT = 1000;
const KILL_AT = 2000;

export class CodexLinks {
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(private readonly deps: CodexLinksDeps) {}

  start(): void {
    const every = this.deps.intervalMs ?? 3000;
    if (every <= 0) return;
    const look = () => {
      this.sweeping ??= this.sweep()
        .catch((err) => this.deps.log?.("looking for left Codex servers failed", err))
        .finally(() => {
          this.sweeping = undefined;
        });
    };
    look();
    this.timer = setInterval(look, every);
    this.timer.unref?.();
  }

  /** The servers go on: they belong to their windows, not to the daemon. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
  }

  /** The thread's window was just closed for good: resolves when nothing of its Codex runs, and removes its files. */
  async end(threadId: string): Promise<void> {
    const socket = codexSocket(this.deps.ccxHome, threadId);
    const pid = readPid(socket);
    const server = pid === undefined ? undefined : await serverOf(socket, pid);
    if (server) await this.finish(socket, server.pgid, TERM_AT);
    for (const file of [socket, `${socket}.pid`, `${socket}.log`]) rmSync(file, { force: true });
  }

  /** One pass: ends the servers whose terminal is gone. */
  async sweep(): Promise<void> {
    let names: string[];
    try {
      names = readdirSync(codexRunDir(this.deps.ccxHome));
    } catch {
      return; // no Codex thread so far
    }
    await Promise.all(
      names.map(async (name) => {
        if (!name.endsWith(".sock.pid")) return;
        const socket = join(codexRunDir(this.deps.ccxHome), name.slice(0, -".pid".length));
        const pid = readPid(socket);
        if (pid === undefined) return;
        const server = await serverOf(socket, pid);
        // The window's process is the leader of the server's group. While it lives, so does the thread's Codex.
        if (server && alive(server.pgid)) return;
        if (server) {
          this.deps.log?.(`ending the Codex server of a closed window (pid ${pid})`);
          await this.finish(socket, server.pgid, 0);
        }
        // Unless the window was opened again meanwhile.
        if (readPid(socket) === pid) rmSync(`${socket}.pid`, { force: true });
      }),
    );
  }

  /**
   * Ends what the group `pgid` runs on the socket: the server, a terminal that did not go with its window, and what a
   * `codex` that is a script of its package manager started. `termAt`: how long it may take to end by itself.
   */
  private async finish(socket: string, pgid: number, termAt: number): Promise<void> {
    const mine = async () =>
      (await processes((all) => all.filter((p) => p.pgid === pgid))).filter((p) => p.args.includes(`unix://${socket}`));
    let left = await mine();
    const commands = new Map<number, string>();
    const from = Date.now();
    const signals: [number, NodeJS.Signals][] = [
      [termAt, "SIGTERM"],
      [termAt + TERM_AGAIN_AT - TERM_AT, "SIGTERM"],
      [KILL_AT, "SIGKILL"],
    ];
    while (left.length > 0 && Date.now() - from < KILL_AT + 1000) {
      const next = signals[0];
      if (next && Date.now() - from >= next[0]) {
        signals.shift();
        const pids = left.map((p) => p.pid);
        // Known by their parent only as long as that one lives.
        for (const p of await processes((all) => below(all, pids))) commands.set(p.pid, p.args);
        for (const pid of pids) {
          commands.delete(pid);
          signal(pid, next[1]);
        }
      }
      await Bun.sleep(50);
      // Looked up again each time: a pid that ended may be another program's a moment later.
      left = await mine();
    }
    for (const name of ["SIGTERM", "SIGKILL"] as const) {
      const orphans = commands.size === 0 ? [] : await processes((all) => all.filter((p) => commands.has(p.pid)));
      const still = orphans.filter((p) => p.args !== "" && commands.get(p.pid) === p.args);
      if (still.length === 0) break;
      for (const p of still) signal(p.pid, name);
      await Bun.sleep(300);
    }
    if (left.length > 0) this.deps.log?.(`Codex did not end (pid ${left.map((p) => p.pid).join(", ")})`);
  }
}

function readPid(socket: string): number | undefined {
  try {
    const pid = Number(readFileSync(`${socket}.pid`, "utf8").trim());
    return Number.isInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** What `pick` wants of everything that runs: command lines are read for that only. */
async function processes(pick: (all: Entry[]) => Entry[]): Promise<Process[]> {
  const reader = processReader();
  if (reader) {
    const found = pick(reader.table().list());
    return found.map(({ pid, ppid, pgid }) => ({ pid, ppid, pgid, args: reader.args(pid) ?? "" }));
  }
  const r = await exec(["ps", "-ww", "-axo", "pid=,ppid=,pgid=,args="], { timeoutMs: 5000 });
  const args = new Map<number, string>();
  const all = r.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) return [];
    args.set(Number(m[1]), m[4] as string);
    return [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) }];
  });
  return pick(all).map((p) => ({ ...p, args: args.get(p.pid) ?? "" }));
}

/** Children of `pids`, and theirs. */
function below(all: Entry[], pids: readonly number[]): Entry[] {
  const found = new Set(pids);
  const out: Entry[] = [];
  for (let before = -1; before !== out.length; ) {
    before = out.length;
    for (const p of all) {
      if (found.has(p.pid) || !found.has(p.ppid)) continue;
      found.add(p.pid);
      out.push(p);
    }
  }
  return out;
}

/** The server of `socket`, when the pid its script wrote down is still that. */
async function serverOf(socket: string, pid: number): Promise<Process | undefined> {
  return (await processes((all) => all.filter((p) => p.pid === pid))).find((p) => p.args.includes(serverArgs(socket)));
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // It ended meanwhile.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
