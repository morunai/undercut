/**
 * A daemon of its own with the real Claude Code and a local model (opt-in tests; CCX_TEST_CLAUDE is the program).
 *
 * Nothing leaves the machine and nothing of the user's is read: HOME and Claude Code's config are temp folders, tmux
 * has a socket of its own. The daemon is a process of its own, because tmux and so Claude Code get its environment.
 * Two clients listen, as a Mac and an iPhone do.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOOK_HEADERS,
  type PromptRequest,
  type StateSnapshot,
  type Statusline,
  type Thread,
  type ThreadStatus,
  type TranscriptMessage,
} from "@ccx/protocol";
import type { BusEvent } from "../../src/events";
import { tempDir, testTmuxSocket } from "../../src/testing";
import { startFakeModel } from "./fake-model";

const KEY = "sk-ant-test-000000000000";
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
class Client {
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

export async function startRealClaude(
  claude: string,
  name: string,
  opts: { path?: string; main?: string; moreModels?: string[] } = {},
) {
  const socket = `${testTmuxSocket()}-${name}`;
  const root = realpathSync(tempDir(`${name}-`));
  const repo = join(root, "repo");
  const config = join(root, ".claude");
  const log = join(root, "daemon.log");
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = `http://127.0.0.1:${probe.port}`;
  await probe.stop(true);
  const model = startFakeModel();
  const env = {
    PATH: opts.path ?? process.env.PATH,
    HOME: root,
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    CCX_HOME: join(root, "ccx"),
    CCX_PORT: new URL(url).port,
    CCX_TMUX_SOCKET: socket,
    CCX_TAILSCALE: "off",
    CCX_CLAUDE_BIN: claude,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: KEY,
    ANTHROPIC_BASE_URL: model.url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    // Claude Code looks for an editor on PATH and would open the user's (/keybindings, /memory).
    EDITOR: "true",
    VISUAL: "true",
  };
  mkdirSync(repo);
  mkdirSync(join(config, "projects"), { recursive: true });
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout;
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      hasSeenAutoDefaultNudge: true, // an offer that would cover the prompt
      theme: "dark",
      // What an account is offered beside the usual ones.
      additionalModelOptionsCache: opts.moreModels?.map((value) => ({
        value,
        label: value,
        description: "Another one",
      })),
      customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
      projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }),
  );
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      permissions: { defaultMode: "default", allow: ["Bash(sleep:*)", "Bash(exit:*)", "Write"] },
      skipDangerousModePermissionPrompt: true, // its warning was accepted before
    }),
  );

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
      token = readFileSync(join(env.CCX_HOME, "token"), "utf8").trim();
      return (await api("GET", "/v1/state")).httpStatus === 200;
    } catch {
      return false;
    }
  }

  async function start(main = opts.main ?? MAIN): Promise<void> {
    const out = openSync(log, "a");
    daemon = spawn(process.execPath, [main, "daemon"], { env, stdio: ["ignore", out, out] });
    closeSync(out);
    await until(up, "the daemon").catch((err) => {
      throw new Error(`${err.message}\n${readFileSync(log, "utf8")}`);
    });
    for (const c of clients) await c.connect(url, token);
  }

  /** The daemon alone: tmux and Claude Code go on. */
  async function stopDaemon(): Promise<void> {
    for (const c of clients) c.close();
    const running = daemon;
    daemon = undefined;
    if (!running || running.exitCode !== null) return;
    const exited = new Promise((done) => running.once("exit", done));
    running.kill("SIGTERM");
    await exited;
  }

  async function close(): Promise<void> {
    await stopDaemon();
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    await Bun.sleep(1000); // a Claude Code that ends still writes its logs, and the folder is removed next
    model.stop();
  }

  const tmux = (...args: string[]) => spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).stdout;

  /** A thread that exists, as its clients see it and as a person at the terminal does. */
  function thread(id: string, pane: string) {
    const screen = () => tmux("capture-pane", "-p", "-t", pane);
    return {
      id,
      pane,
      screen,
      statuses: (from = 0) => phone.statuses(id, from),
      key: (...keys: string[]) => tmux("send-keys", "-t", pane, ...keys),
      type: (text: string) => tmux("send-keys", "-t", pane, "-l", text),
      tty: () => tmux("display-message", "-p", "-t", pane, "#{pane_tty}").trim().replace("/dev/", ""),
      ready: async () => {
        await until(() => /^❯/m.test(screen()), "Claude Code is ready").catch((err) => {
          throw new Error(`${err.message}\n${screen()}`);
        });
        await until(() => phone.events.some((e) => e.type === "session.started" && e.threadId === id), "its session");
        await Bun.sleep(500); // it takes input a moment after it draws the box
      },
      /** Both clients have been told; how long that took. */
      is: (s: ThreadStatus, ms?: number) =>
        until(() => clients.every((c) => c.thread(id)?.status === s), s, ms).catch((err) => {
          throw new Error(`${err.message}, is ${clients.map((c) => c.thread(id)?.status)}\n${screen()}`);
        }),
      /** No client shows a working line. */
      quiet: (ms = 1500) => until(() => clients.every((c) => !c.showsWorkingLine(id)), "no working line", ms),
      now: async () => (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === id) as Thread,
      send: (text: string, extra: Partial<PromptRequest> = {}) =>
        api("POST", `/v1/threads/${id}/prompt`, { text, ...extra }),
      /** Sends a prompt and waits until both clients saw its turn begin and end. */
      turn: async (text: string) => {
        const at = Date.now();
        const sent = await api("POST", `/v1/threads/${id}/prompt`, { text });
        if (sent.httpStatus !== 200) throw new Error(`"${text}" refused: ${JSON.stringify(sent)}\n${screen()}`);
        await until(
          () =>
            clients.every((c) => {
              const s = c.statuses(id, at);
              return s.includes("working") && s.at(-1) === "idle";
            }),
          `the turn of "${text}"`,
        ).catch((err) => {
          throw new Error(`${err.message}: ${clients.map((c) => c.statuses(id, at))}\n${screen()}`);
        });
      },
      stop: () => api("POST", `/v1/threads/${id}/interrupt`),
      patch: (body: object) => api("PATCH", `/v1/threads/${id}`, body),
      said: async () =>
        (await api<{ messages: TranscriptMessage[] }>("GET", `/v1/threads/${id}/transcript`)).messages.flatMap((m) =>
          m.kind === "user" ? [m.text] : [],
        ),
    };
  }

  await start();
  const created = await api("POST", "/v1/projects", { repoPath: repo });
  const projectId = ((created.project as { id: string } | undefined)?.id ?? created.id) as string;

  return {
    api,
    model,
    mac,
    phone,
    repo,
    git,
    projectId,
    tmux,
    thread,
    start,
    stopDaemon,
    close,
    log: () => readFileSync(log, "utf8"),
    /** A new thread with Claude Code at its prompt. */
    open: async (body: object = {}) => {
      const made = await api<{ thread: Thread }>("POST", "/v1/threads", { projectId, ...body });
      const t = thread(made.thread.id, made.thread.tmuxPaneId as string);
      await t.ready();
      return t;
    },
    read: (text: string) => until(() => model.asked.some((a) => a.includes(text)), `${text} read`),
  };
}

export type RealClaude = Awaited<ReturnType<typeof startRealClaude>>;
