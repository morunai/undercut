/**
 * The Codex servers of the threads (codex/launch.ts): the link to each that runs (codex/link.ts), and their end.
 *
 * The folder of their sockets says which there are, so a server is found however its window was started: by the daemon,
 * before it, or by a click on a placeholder.
 *
 * A server ends with its window, except in the middle of a turn: hung up on, it finishes the turn first, alone, for as
 * long as that takes, and keeps the conversation locked meanwhile. So whatever is left of a window that is gone is
 * ended here, at once when a thread is deleted and by a look every few seconds otherwise. A server that is made to end in
 * a turn leaves the commands it runs behind; they end with it here, as they do when it ends by itself.
 *
 * Only processes of ccx's own are ever signalled. A pid says nothing, it may belong to the user's own Codex by now (the
 * ChatGPT app and editors run app servers too): the command line must name this thread's socket.
 */
import {
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  watch,
} from "node:fs";
import { basename, join } from "node:path";
import type { ClaudeModel, PromptDelivery, PromptWhileWorking } from "@ccx/protocol";
import { CcxError } from "../errors";
import { processReader } from "../system/processes";
import { exec } from "../tmux/exec";
import { dropHistory } from "./history";
import { codexRunDir, codexSocket, serverArgs } from "./launch";
import { type CodexLink, type CodexLinkDeps, SERVER_ENDED } from "./link";

/** What only the server's process tells its link. */
export type CodexServer = Pick<CodexLinkDeps, "threadId" | "socket" | "since" | "open" | "terminal" | "prompted">;

export interface CodexLinksDeps {
  /** Config.home. */
  ccxHome: string;
  /** Default 3000 ms; 0 disables the timer (call sweep() yourself). */
  intervalMs?: number;
  /** Follows a server from now on; undefined: nobody's. Default: none is followed. */
  link?: (server: CodexServer) => CodexLink | undefined;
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
/** For the turn of a server that is to end anyway. */
const INTERRUPT_MS = 1000;

export class CodexLinks {
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping: Promise<void> | undefined;
  private lookAgain = false;
  private stopped = false;
  /** Nothing is told any more: the store may be closed. */
  private over = false;
  private watcher: FSWatcher | undefined;
  /** By thread, with the pid of the server it follows. */
  private readonly links = new Map<string, { pid: number; link: CodexLink }>();
  /** Threads whose next server starts with a prompt. */
  private readonly prompted = new Set<string>();
  /** The server a thread had before its window was started again: it may take a moment to end. */
  private readonly before = new Map<string, number>();

  constructor(private readonly deps: CodexLinksDeps) {}

  start(): void {
    const every = this.deps.intervalMs ?? 3000;
    if (every <= 0) return;
    this.look();
    this.timer = setInterval(() => this.look(), every);
    this.timer.unref?.();
    try {
      const dir = codexRunDir(this.deps.ccxHome);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.watcher = watch(dir, (_event, name) => {
        if (!name?.endsWith(".log")) this.look();
      });
      this.watcher.on("error", () => this.watcher?.close());
    } catch (err) {
      this.deps.log?.("new Codex servers are found a few seconds later", err);
    }
  }

  private look(): void {
    if (this.sweeping) {
      this.lookAgain = true;
      return;
    }
    this.lookAgain = false;
    this.sweeping = this.sweep()
      .catch((err) => this.deps.log?.("looking for Codex servers failed", err))
      .finally(() => {
        this.sweeping = undefined;
        if (this.lookAgain && !this.stopped) this.look();
      });
  }

  /** The servers go on: they belong to their windows, not to the daemon. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.watcher?.close();
    await this.sweeping;
    await Promise.race([Promise.all([...this.links.values()].map(({ link }) => link.leave())), Bun.sleep(1000)]);
    this.over = true;
    for (const { link } of this.links.values()) link.close();
    this.links.clear();
  }

  // -- for the threads ---------------------------------------------------------------------------

  /** Its window is about to start Codex, with a prompt or without. */
  launching(threadId: string, prompted: boolean): void {
    if (prompted) this.prompted.add(threadId);
    else this.prompted.delete(threadId);
    const old = readPid(codexSocket(this.deps.ccxHome, threadId));
    if (old !== undefined) this.before.set(threadId, old);
    this.unlink(threadId);
  }

  async prompt(threadId: string, text: string, whileWorking?: PromptWhileWorking): Promise<PromptDelivery> {
    return (await this.linkOf(threadId)).prompt(text, whileWorking);
  }

  /** Its terminal takes input: nothing is asked there, and no turn runs unless `whileWorking`. */
  async ready(threadId: string, whileWorking?: PromptWhileWorking): Promise<void> {
    await (await this.linkOf(threadId)).ready(whileWorking);
  }

  async interrupt(threadId: string): Promise<void> {
    await (await this.linkOf(threadId)).interrupt();
  }

  async models(threadId: string): Promise<ClaudeModel[]> {
    return (await this.linkOf(threadId)).models();
  }

  async choose(threadId: string, model: string | undefined, effort: string | undefined): Promise<void> {
    await (await this.linkOf(threadId)).choose(model, effort);
  }

  /** Whether the thread's terminal shows this conversation. */
  shows(threadId: string, sessionId: string): boolean {
    return this.links.get(threadId)?.link.conversation === sessionId;
  }

  /** Another thread whose Codex has this conversation open, shown or not. */
  async holder(sessionId: string, threadId: string): Promise<string | undefined> {
    const others = [...this.links].filter(([id]) => id !== threadId);
    const has = await Promise.all(others.map(([, { link }]) => link.holds(sessionId).catch(() => false)));
    return others[has.indexOf(true)]?.[0];
  }

  /** The thread's status may be wrong: Codex is asked. */
  recheck(threadId: string): void {
    this.links.get(threadId)?.link.recheck();
  }

  /** A window that was just opened has its server in a moment. */
  private async linkOf(threadId: string): Promise<CodexLink> {
    // The window's script waits as long.
    for (const until = Date.now() + 10_000; ; await Bun.sleep(50)) {
      const found = this.links.get(threadId);
      // Not that of the window before.
      if (found && found.pid === readPid(codexSocket(this.deps.ccxHome, threadId))) return found.link;
      if (Date.now() > until) {
        const starting = readPid(codexSocket(this.deps.ccxHome, threadId)) !== undefined;
        throw new CcxError(
          "conflict",
          starting ? "Codex is still starting; try again in a moment." : `${SERVER_ENDED}.`,
        );
      }
      this.look();
    }
  }

  /** Conversations that were deleted with their thread. Codex keeps its own copy. */
  forget(sessionIds: readonly string[]): void {
    for (const id of sessionIds) dropHistory(this.deps.ccxHome, id);
  }

  /** Its turn is over, if Codex can be told within `waitMs`. */
  async halt(threadId: string, waitMs: number): Promise<void> {
    const link = this.links.get(threadId)?.link;
    if (link?.following) await link.halt(waitMs).catch(() => {});
  }

  /**
   * The thread's window was just closed for good, or has something else in it: resolves when nothing of its Codex runs,
   * and removes its files. False: something did not end.
   */
  async end(threadId: string): Promise<boolean> {
    const socket = codexSocket(this.deps.ccxHome, threadId);
    const pid = readPid(socket);
    const server = pid === undefined ? undefined : await processOf(pid);
    const ended = !isServer(server, socket) || (await this.finish(threadId, socket, server.pgid, TERM_AT));
    this.unlink(threadId);
    this.before.delete(threadId);
    for (const file of [socket, `${socket}.pid`, `${socket}.log`]) rmSync(file, { force: true });
    return ended;
  }

  private unlink(threadId: string): void {
    this.links.get(threadId)?.link.close();
    this.links.delete(threadId);
  }

  /** One pass: follows the servers whose terminal runs, ends those whose terminal is gone. */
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
        const threadId = name.slice(0, -".sock.pid".length);
        const socket = join(codexRunDir(this.deps.ccxHome), name.slice(0, -".pid".length));
        const pid = readPid(socket);
        if (pid === undefined) return;
        const found = await processOf(pid);
        const server = isServer(found, socket) ? found : undefined;
        // Its script has not become Codex yet (the same words, but another command), or is just doing so (no words; a
        // server that was killed has none either).
        const young = () => Date.now() - (statSync(`${socket}.pid`, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 5000;
        if (found && !server && (found.args === "" ? young() : found.args.includes(socket))) return;
        // The window's process is the leader of the server's group. While it lives, so does the thread's Codex.
        if (server && alive(server.pgid)) {
          this.follow(threadId, socket, server);
          return;
        }
        if (server) {
          this.deps.log?.(`ending the Codex server of a closed window (pid ${pid})`);
          await this.finish(threadId, socket, server.pgid, 0);
        }
        const now = this.links.get(threadId);
        if (now?.pid === pid) {
          now.link.serverGone();
          this.links.delete(threadId);
        } else if (!now && this.before.get(threadId) !== pid) await this.lost(threadId, socket);
        // Unless the window was opened again meanwhile.
        if (readPid(socket) === pid) rmSync(`${socket}.pid`, { force: true });
      }),
    );
  }

  /** It died while the daemon was away. A terminal that is still there is of no use, and its thread may say it works. */
  private async lost(threadId: string, socket: string): Promise<void> {
    const terminal = (await processes((all) => all)).find((p) => p.args.includes(`--remote unix://${socket}`));
    if (!terminal) return;
    const server = {
      threadId,
      socket,
      since: 0,
      open: () => !this.over && alive(terminal.pid),
      terminal: async () => false,
    };
    this.deps.link?.(server)?.serverGone();
  }

  private follow(threadId: string, socket: string, { pid, pgid }: Entry): void {
    const now = this.links.get(threadId);
    if (this.before.get(threadId) === pid) return;
    // Its socket comes a moment after its pid.
    if (!this.deps.link || now?.pid === pid || !lstatSync(socket, { throwIfNoEntry: false })) return;
    this.unlink(threadId);
    const link = this.deps.link({
      threadId,
      socket,
      since: statSync(`${socket}.pid`, { throwIfNoEntry: false })?.mtimeMs ?? Date.now(),
      open: () => !this.over && alive(pgid),
      terminal: () => hasClient(pgid, socket),
      prompted: this.prompted.delete(threadId),
    });
    if (!link) return;
    this.links.set(threadId, { pid, link });
    link.start();
  }

  /**
   * Ends what the group `pgid` runs on the socket: the server, a terminal that did not go with its window, and what a
   * `codex` that is a script of its package manager started. `termAt`: how long it may take to end by itself.
   */
  private async finish(threadId: string, socket: string, pgid: number, termAt: number): Promise<boolean> {
    // Told to stop, it has nothing to finish, and Codex notes the turn as interrupted.
    await this.halt(threadId, INTERRUPT_MS);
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
    return left.length === 0;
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

/**
 * Whether the terminal has connected to the server: macOS lists every connection to a socket under its name, beside the
 * socket itself. Codex gives a long path a short one to listen on. The server is all of the group that has its words: a
 * `codex` that is a script of its package manager waits for the one that listens.
 */
async function hasClient(pgid: number, socket: string): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  let name = socket;
  try {
    name = readlinkSync(socket);
  } catch {
    // It listens on the path itself.
  }
  const servers = (await processes((all) => all.filter((p) => p.pgid === pgid))).filter((p) => isServer(p, socket));
  const pids = servers.map((p) => p.pid).join(",");
  if (pids === "") return false;
  const r = await exec(["/usr/sbin/lsof", "-a", "-w", "-n", "-P", "-p", pids, "-U", "-Fn"], { timeoutMs: 5000 });
  return r.stdout.split("\n").filter((line) => line.endsWith(basename(name))).length > 1;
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

const processOf = async (pid: number): Promise<Process | undefined> =>
  (await processes((all) => all.filter((p) => p.pid === pid)))[0];

/** The pid its script wrote down may be somebody else's by now. */
const isServer = (p: Process | undefined, socket: string): p is Process =>
  p?.args.includes(serverArgs(socket)) === true;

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
