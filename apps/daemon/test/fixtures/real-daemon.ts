/**
 * A daemon of its own for the opt-in tests with a real agent, and the apps that listen to it. The daemon is a process of
 * its own, because tmux and so the agent get its environment. Two clients listen, as a Mac and an iPhone do.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOOK_HEADERS, type StateSnapshot, type Statusline, type Thread, type ThreadStatus } from "@ccx/protocol";
import type { BusEvent } from "../../src/events";

const MAIN = join(import.meta.dir, "../../src/cli/main.ts");

type Seen = BusEvent & { at: number };

export async function until(cond: () => unknown, what: string, ms = 15_000): Promise<number> {
  const from = Date.now();
  while (!(await cond())) {
    if (Date.now() - from > ms) throw new Error(`not in time: ${what}`);
    await Bun.sleep(20);
  }
  return Date.now() - from;
}

/** One app: the snapshot it loads when it connects, and the events after it. */
export class Client {
  readonly events: Seen[] = [];
  private readonly threads = new Map<string, Thread>();
  private readonly working = new Set<string>();
  private socket: WebSocket | undefined;

  async connect(url: string, token: string): Promise<void> {
    const headers = { authorization: `Bearer ${token}` };
    const socket = new WebSocket(`${url.replace("http", "ws")}/v1/events`, { headers } as unknown as string);
    this.socket = socket;
    const early: Seen[] = [];
    let live = false;
    socket.onmessage = (m) => {
      const e = { ...(JSON.parse(String(m.data)) as BusEvent), at: Date.now() };
      if (live) this.take(e);
      else early.push(e);
    };
    await until(() => early.length > 0, "the event stream");
    const state = (await (await fetch(`${url}/v1/state`, { headers })).json()) as StateSnapshot;
    this.threads.clear();
    this.working.clear();
    for (const t of state.threads) this.threads.set(t.id, t);
    for (const a of state.activities ?? []) if (a.state === "working") this.working.add(a.threadId);
    live = true;
    for (const e of early) this.take(e);
  }

  private take(e: Seen): void {
    this.events.push(e);
    if (e.type === "thread.created" || e.type === "thread.updated") {
      this.threads.set(e.payload.thread.id, e.payload.thread);
    } else if (e.type === "thread.status") {
      const t = this.threads.get(e.payload.threadId);
      if (t) this.threads.set(t.id, { ...t, status: e.payload.status });
    } else if (e.type === "thread.activity") {
      if (e.payload.activity?.state === "working") this.working.add(e.payload.threadId);
      else this.working.delete(e.payload.threadId);
    }
  }

  close(): void {
    this.socket?.close();
  }

  thread(id: string): Thread | undefined {
    return this.threads.get(id);
  }

  statusline(id: string): Statusline | undefined {
    return this.events
      .flatMap((e) => (e.type === "statusline" && e.threadId === id ? [e.payload.statusline] : []))
      .at(-1);
  }

  showsWorkingLine(id: string): boolean {
    return this.working.has(id);
  }

  /** The statuses events brought, in order. */
  statuses(id: string, from = 0): ThreadStatus[] {
    return this.events.flatMap((e) =>
      e.type === "thread.status" && e.threadId === id && e.at >= from ? [e.payload.status] : [],
    );
  }
}

/** A port nobody listens on. */
export async function freeUrl(): Promise<string> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = `http://127.0.0.1:${probe.port}`;
  await probe.stop(true);
  return url;
}

/** `env`: all of the daemon's environment, CCX_HOME, CCX_PORT and CCX_TMUX_SOCKET among it. */
export function realDaemon(o: { url: string; log: string; env: Record<string, string | undefined>; main?: string }) {
  const { url, log, env } = o;
  let daemon: ChildProcess | undefined;
  let token = "";
  const mac = new Client();
  const phone = new Client();
  const clients = [mac, phone];

  async function api<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    /** The thread whose Claude asks, as ccx's own tools do. */
    from?: string,
  ): Promise<T & { httpStatus: number }> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(from === undefined ? {} : { [HOOK_HEADERS.threadId]: from }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { httpStatus: res.status, ...((await res.json()) as T) };
  }

  /** The daemon answers and is done starting (503 until then). */
  async function up(): Promise<boolean> {
    try {
      token = readFileSync(join(env.CCX_HOME as string, "token"), "utf8").trim();
      return (await api("GET", "/v1/state")).httpStatus === 200;
    } catch {
      return false;
    }
  }

  async function start(main = o.main ?? MAIN): Promise<void> {
    const out = openSync(log, "a");
    daemon = spawn(process.execPath, [main, "daemon"], { env, stdio: ["ignore", out, out] });
    closeSync(out);
    await until(up, "the daemon").catch((err) => {
      throw new Error(`${err.message}\n${readFileSync(log, "utf8")}`);
    });
    for (const c of clients) await c.connect(url, token);
  }

  /** The daemon alone: tmux and Claude Code go on. SIGKILL: as in a crash. */
  async function stopDaemon(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    for (const c of clients) c.close();
    const running = daemon;
    daemon = undefined;
    if (!running || running.exitCode !== null) return;
    const exited = new Promise((done) => running.once("exit", done));
    running.kill(signal);
    await exited;
  }

  const tmux = (...args: string[]) =>
    spawnSync("tmux", ["-L", env.CCX_TMUX_SOCKET as string, ...args], { encoding: "utf8" }).stdout;

  return { api, mac, phone, clients, tmux, start, stopDaemon, log: () => readFileSync(log, "utf8") };
}
