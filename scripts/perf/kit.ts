/**
 * Shared parts of the daemon scenarios (daemon-scenarios.ts): an isolated daemon, wrappers
 * that count the programs it starts, and the client of the event-loop probe.
 *
 * Isolation: the daemon gets an environment built from scratch (never the caller's CCX_*, TMUX, CLAUDE* or
 * credentials), a temp HOME and CCX_HOME, a free port, its own `tmux -L` socket, a synthetic projects tree and a fake
 * claude. Nothing here can reach the user's daemon, tmux server, claude or ~/.claude.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { round, usage } from "./usage";

const ROOT = resolve(import.meta.dir, "..", "..");

// --- counting the programs the daemon starts ----------------------------------------------------------------------

/** Everything the daemon starts periodically. It finds each on PATH (`/bin/ls`, `scutil`: only at start-up). */
const PROGRAMS = ["tmux", "ps", "lsof", "git"] as const;
/** Which arguments name the operation: `tmux -u -L <socket> <cmd>`, `git -C <repo> <cmd> <sub>`, `ps -o … -p`. */
const OPERATION: Record<(typeof PROGRAMS)[number], string> = {
  tmux: `\${4:-$1}`,
  ps: "$1 $3",
  lsof: "$3",
  git: `\${3:-$1} $4`,
};

/**
 * The daemon's PATH starts with a folder of links to the real programs. count(true) swaps every link for a tiny sh
 * wrapper that logs one line and execs the program; count(false) swaps back. So CPU is measured without wrappers and
 * launches are counted in a window of their own, in one daemon.
 */
export class Programs {
  readonly dir: string;
  private readonly log: string;
  private readonly real = new Map<string, string>();

  constructor(private readonly work: string) {
    this.dir = join(work, "bin");
    this.log = join(work, "launches.log");
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.log, "");
    for (const name of PROGRAMS) {
      const path = Bun.which(name);
      if (!path) throw new Error(`${name} is not on PATH`);
      this.real.set(name, path);
      this.writeWrapper(name, path, OPERATION[name]);
    }
    this.count(false);
  }

  get tmux(): string {
    return this.real.get("tmux") as string;
  }

  count(on: boolean): void {
    for (const [name, path] of this.real) this.link(name, on ? join(this.work, `count-${name}`) : path);
  }

  /** Launches by `pid` since `from` (a value of `mark()`), as `program operation` → count. */
  launches(from: number, pid: number): Map<string, number> {
    const out = new Map<string, number>();
    for (const line of readFileSync(this.log, "utf8").slice(from).split("\n")) {
      const [parent, ...what] = line.trim().split(" ");
      if (Number(parent) !== pid) continue; // a shell in a pane found the wrapper on its PATH
      const key = what.join(" ").trim();
      out.set(key, (out.get(key) ?? 0) + 1);
    }
    return out;
  }

  mark(): number {
    return readFileSync(this.log, "utf8").length;
  }

  /** What one wrapped launch costs on top of a direct one: `/usr/bin/true`, `runs` times each way. */
  wrapperCost(runs = 100): { cpuMs: number; wallMs: number } {
    this.writeWrapper("true", "/usr/bin/true", "$1");
    const cost = (argv: string) => {
      const cpu = usage(process.pid).childCpuMs;
      const at = performance.now();
      for (let i = 0; i < runs; i++) spawnSync(argv, []);
      return { cpu: usage(process.pid).childCpuMs - cpu, wall: performance.now() - at };
    };
    const direct = cost("/usr/bin/true");
    const wrapped = cost(join(this.work, "count-true"));
    return {
      cpuMs: round((wrapped.cpu - direct.cpu) / runs, 2),
      wallMs: round((wrapped.wall - direct.wall) / runs, 2),
    };
  }

  private writeWrapper(name: string, path: string, operation: string): void {
    const file = join(this.work, `count-${name}`);
    writeFileSync(file, `#!/bin/sh\necho "$PPID ${name} ${operation}" >>'${this.log}'\nexec '${path}' "$@"\n`);
    chmodSync(file, 0o755);
  }

  /** Atomic: a launch in this moment finds one or the other. */
  private link(name: string, target: string): void {
    const next = join(this.dir, `.${name}`);
    symlinkSync(target, next);
    renameSync(next, join(this.dir, name));
  }
}

// --- the event-loop probe -----------------------------------------------------------------------------------------

export interface Stalls {
  worstMs: number;
  p99Ms: number;
  /** Time during which a request would have waited more than 20 ms, in total. */
  blockedMs: number;
  /** Highest resident size of the daemon seen (every 20 ms). */
  peakRssMb: number;
}

/**
 * GET /v1/health every few ms from a worker (its own thread, so that reading a large answer in the harness
 * is never mistaken for a stall of the daemon).
 */
export class Probe {
  private readonly worker = new Worker(new URL("./probe-worker.ts", import.meta.url).href);

  constructor(private readonly target: { url: string; token: string; pid: number }) {}

  async start(): Promise<void> {
    await this.call("start");
  }

  /** The delays since start(), after the request in flight was answered. */
  async stop(): Promise<Stalls> {
    return (await this.call("stop")) as Stalls;
  }

  async during<T>(work: () => Promise<T>): Promise<{ value: T; stalls: Stalls }> {
    await this.start();
    const value = await work();
    return { value, stalls: await this.stop() };
  }

  close(): void {
    this.worker.terminate();
  }

  private call(op: "start" | "stop"): Promise<unknown> {
    return new Promise((ok, fail) => {
      this.worker.onmessage = (e) => ok(e.data);
      this.worker.onerror = (e) => fail(new Error(`probe: ${e.message}`));
      this.worker.postMessage({ op, ...this.target });
    });
  }
}

// --- the isolated daemon ------------------------------------------------------------------------------------------

/**
 * Stand-in for claude: an idle screen, or (`working`) a turn in progress whose spinner line changes every second, as
 * the working indicator reads it. Builtins only: it must not start processes of its own.
 */
function fakeClaude(working: boolean): string {
  const head = '#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.346 (Claude Code)"; exit 0; }\n';
  if (!working) return `${head}printf '\\n❯ '\nwhile IFS= read -r line; do printf '❯ '; done\n`;
  return `${head}s=0
while :; do
  s=$((s + 1))
  printf '\\033[H\\033[2J● Bash(bun test)\\n\\n✶ Ideating… (%ss · ↓ %s tokens · esc to interrupt)\\n\\n────────────────────\\n❯ ' $s $((s * 137))
  read -t 1 line
done
`;
}

export interface DaemonOptions {
  /** Compiled `ccxd`; default: from source. */
  bin?: string;
  /** Claude panes show a turn in progress. */
  working?: boolean;
  /** Also in the daemon's environment. */
  env?: Record<string, string>;
  /** Fills the projects tree before the daemon starts (those files are history, never tailed from the start). */
  seed?: (projects: string) => void;
}

/** A client of a thread's terminal. */
export interface Terminal {
  type(text: string): void;
  /** Called with the size of every frame of output. */
  onFrame: ((bytes: number) => void) | undefined;
  close(): void;
}

const live = new Set<IsolatedDaemon>();
/** Ctrl-C must not leave a daemon, a tmux server or a gigabyte of transcripts behind. */
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void Promise.allSettled([...live].map((d) => d.stop())).then(() => process.exit(130));
  });
}

export class IsolatedDaemon {
  readonly work = realpathSync(mkdtempSync(join(tmpdir(), "ccx-scenario-")));
  readonly projects = join(this.work, "projects");
  readonly repo = join(this.work, "repo");
  readonly programs = new Programs(this.work);
  private readonly socket = `ccx-scenario-${process.pid}-${live.size}-${Date.now().toString(36)}`;
  private child: ChildProcess | undefined;
  private command: string[] = [];
  private env: Record<string, string> = {};
  private base = "";
  private token = "";
  private probes: Probe[] = [];

  static async start(opts: DaemonOptions = {}): Promise<IsolatedDaemon> {
    const d = new IsolatedDaemon();
    live.add(d);
    try {
      await d.launch(opts);
      return d;
    } catch (err) {
      await d.stop();
      throw err;
    }
  }

  get pid(): number {
    return this.child?.pid as number;
  }

  get headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "content-type": "application/json" };
  }

  /** The tmux server of this daemon; undefined while there is none. */
  tmuxPid(): number | undefined {
    return Number(this.tmux("display-message", "-p", "#{pid}")) || undefined;
  }

  fetch(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      method,
      headers: { ...this.headers, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async api<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const res = await this.fetch(method, path, body, headers);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  /** A hook of the claude in `threadId`, as packages/hooks sends it. */
  async hook(threadId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    const headers = { "x-ccx-thread-id": threadId };
    if (event === "Statusline") await this.api("POST", "/v1/statusline", payload, headers);
    else await this.api("POST", `/v1/hooks/${event}`, { hook_event_name: event, ...payload }, headers);
  }

  /** An event stream client; resolves once its snapshot arrived. */
  async events(onEvent: (event: { type: string; threadId?: string }, text: string) => void): Promise<WebSocket> {
    const ws = new WebSocket(`${this.base.replace("http", "ws")}/v1/events`, { headers: this.headers } as never);
    await new Promise<void>((ok, fail) => {
      ws.onerror = () => fail(new Error("event stream failed"));
      ws.onmessage = (e) => {
        const text = String(e.data);
        const event = JSON.parse(text) as { type: string; threadId?: string };
        if (event.type === "snapshot") ok();
        else onEvent(event, text);
      };
    });
    return ws;
  }

  /** Resolves once the terminal is ready. */
  async terminal(threadId: string, cols: number, rows: number): Promise<Terminal> {
    const url = `${this.base.replace("http", "ws")}/v1/threads/${threadId}/pty?cols=${cols}&rows=${rows}`;
    const ws = new WebSocket(url, { headers: this.headers } as never);
    ws.binaryType = "arraybuffer";
    const encoder = new TextEncoder();
    const terminal: Terminal = {
      type: (text) => ws.send(encoder.encode(text)),
      onFrame: undefined,
      close: () => ws.close(),
    };
    await new Promise<void>((ok, fail) => {
      ws.onclose = (e) => fail(new Error(`terminal closed: ${e.reason}`));
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") terminal.onFrame?.((e.data as ArrayBuffer).byteLength);
        else if (e.data.includes('"ready"')) ok();
      };
    });
    return terminal;
  }

  probe(): Probe {
    const p = new Probe({ url: `${this.base}/v1/health`, token: this.token, pid: this.pid });
    this.probes.push(p);
    return p;
  }

  async stop(): Promise<void> {
    live.delete(this);
    for (const p of this.probes) p.close();
    await this.terminate();
    this.tmux("kill-server");
    rmSync(join("/tmp", `tmux-${process.getuid?.()}`, this.socket), { force: true }); // tmux leaves it behind
    rmSync(this.work, { recursive: true, force: true });
  }

  /** A new daemon process on the same data and tmux server: how a daemon starts on every day but the first. */
  async restart(): Promise<void> {
    await this.terminate();
    await this.run();
  }

  private async terminate(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((ok) => child.once("exit", ok));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timer);
  }

  /** On this daemon's socket, in the same folder as the daemon's own calls (no TMUX_TMPDIR). */
  private tmux(...argv: string[]): string {
    return spawnSync(this.programs.tmux, ["-L", this.socket, ...argv], { encoding: "utf8", env: {} }).stdout;
  }

  private async launch(opts: DaemonOptions): Promise<void> {
    if (process.platform !== "darwin") throw new Error("macOS only (proc_pid_rusage)");
    const home = join(this.work, "home");
    mkdirSync(home, { recursive: true });
    mkdirSync(this.projects, { recursive: true });
    writeFileSync(join(home, ".zshrc"), ""); // no first-run wizard in shells
    const claude = join(this.work, "claude");
    writeFileSync(claude, fakeClaude(opts.working === true));
    chmodSync(claude, 0o755);
    opts.seed?.(this.projects);
    this.env = opts.env ?? {};
    this.command = opts.bin
      ? [resolve(opts.bin), "daemon"]
      : [process.execPath, join(ROOT, "apps/daemon/src/cli/main.ts"), "daemon"];
    await this.run();
  }

  private async run(): Promise<void> {
    const port = freePort();
    this.base = `http://127.0.0.1:${port}`;
    const ccxHome = join(this.work, "ccx-home");
    const errors = join(this.work, "daemon.err");
    const fd = openSync(errors, "w");
    this.child = spawn(this.command[0] as string, this.command.slice(1), {
      cwd: this.work,
      stdio: ["ignore", "ignore", fd],
      env: {
        PATH: `${this.programs.dir}:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: join(this.work, "home"),
        TMPDIR: tmpdir(),
        SHELL: "/bin/zsh",
        LANG: "en_US.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
        CCX_HOME: ccxHome,
        CCX_PORT: String(port),
        CCX_TAILSCALE: "off",
        CCX_TMUX_SOCKET: this.socket,
        CCX_CLAUDE_PROJECTS_DIR: this.projects,
        CCX_CLAUDE_BIN: join(this.work, "claude"),
        CCX_WORKTREE_ROOT: join(this.work, "worktrees"),
        ...this.env,
      },
    });
    closeSync(fd);
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      if (this.child.exitCode !== null || this.child.signalCode !== null) break;
      try {
        this.token = readFileSync(join(ccxHome, "token"), "utf8").trim();
        // Health answers before recovery is done; the state does not.
        if ((await this.fetch("GET", "/v1/state")).ok) return;
      } catch {
        // not up yet
      }
      await Bun.sleep(50);
    }
    throw new Error(`the daemon did not start: ${existsSync(errors) ? readFileSync(errors, "utf8") : ""}`);
  }
}

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = s;
  s.stop(true);
  return port;
}
