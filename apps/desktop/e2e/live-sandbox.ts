/**
 * Sandbox for the GUI e2e with the REAL daemon and the REAL `claude` (e2e/live.spec.ts, docs/acceptance/desktop.md).
 *
 * Isolation (same rules as scripts/acceptance/m2.ts):
 * - everything under $LIVE_ROOT (default: the session scratchpad `desktop-e2e`), wiped at start only if it is empty or
 *   carries the `.ccx-desktop-e2e` marker this file leaves in it
 * - temp CCX_HOME, CCX_PORT 47931, CCX_TAILSCALE=off, its own tmux server `-L ccx-desktop-e2e` (never `ccx`, never
 *   the default server)
 * - CCX_CLAUDE_BIN = wrapper that execs the real claude with `--model haiku --permission-mode default`; ccx injects
 *   its hooks and MCP per launch (`--settings` / `--mcp-config`), nothing is installed globally; the real HOME is
 *   kept because claude needs its auth
 * - Vite dev (port 1420) runs with this CCX_HOME / CCX_PORT, so its /v1 proxy talks to the sandbox daemon only
 *
 * Every process started here runs in its own process group and is killed in `stop()`, plus the claude processes
 * whose argv carries this sandbox's launch settings. Nothing else is touched.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../..");
const DESKTOP = resolve(import.meta.dirname, "..");
const CLI = join(REPO, "apps/daemon/src/cli/main.ts");
const MARKER = ".ccx-desktop-e2e";

export const ROOT = resolve(process.env.LIVE_ROOT ?? "/private/tmp/claude-501/s/459903984841/scratchpad/desktop-e2e");
export const SOCKET = process.env.LIVE_TMUX_SOCKET ?? "ccx-desktop-e2e";
export const PORT = Number(process.env.LIVE_PORT ?? 47931);
export const VITE_PORT = 1420; // vite.config.ts DEV_PORT (strictPort; the dev proxy only trusts this origin)
export const CCX_HOME = join(ROOT, "ccx-home");
export const LOGS = join(ROOT, "logs");
const BIN = join(ROOT, "bin");
const WT_ROOT = join(ROOT, "wt");
export const REPO_DIR = join(ROOT, "notes");
export const WORKSPACE_DIR = join(ROOT, "acme");
const LAUNCH_SETTINGS = join(CCX_HOME, "launch-settings.json");
const DAEMON_URL = `http://127.0.0.1:${PORT}`;

if (SOCKET === "ccx" || SOCKET === "default" || !SOCKET.startsWith("ccx-")) {
  throw new Error(`refusing tmux socket "${SOCKET}" (must be a dedicated ccx-* socket, never ccx)`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function log(msg: string): void {
  mkdirSync(LOGS, { recursive: true });
  const line = `${new Date().toISOString()} ${msg}`;
  writeFileSync(join(LOGS, "run.log"), `${line}\n`, { flag: "a" });
  console.log(line);
}

function sh(cmd: string, args: string[], opts: { cwd?: string; allowFail?: boolean } = {}): string {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: "utf8" });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd} ${args.join(" ")} → ${r.status}: ${r.stderr}`);
  return r.stdout ?? "";
}
export const tmux = (...a: string[]) => sh("tmux", ["-L", SOCKET, ...a], { allowFail: true });

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Real claude processes of this sandbox: argv[0] is claude and argv carries our launch settings. */
export function claudeProcs(): number[] {
  const out = sh("ps", ["-axww", "-o", "pid=,args="]);
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const args = m[2] ?? "";
    const argv0 = args.split(" ")[0] ?? "";
    if ((basename(argv0) === "claude" || argv0.includes("/claude/versions/")) && args.includes(LAUNCH_SETTINGS)) {
      pids.push(Number(m[1]));
    }
  }
  return pids;
}

function git(cwd: string, ...a: string[]): void {
  sh("git", ["-C", cwd, ...a]);
}

function initRepo(dir: string, readme: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "desktop-e2e@example.invalid");
  git(dir, "config", "user.name", "ccx desktop e2e");
  writeFileSync(join(dir, "README.md"), readme);
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "init");
}

/** Fresh scratch tree: a repo `notes/` and a workspace `acme/` (not a repo) holding the repos `api/` and `web/`. */
export function prepare(): void {
  tmux("kill-server"); // stale server from an earlier run (dedicated socket: ours by construction)
  for (const pid of claudeProcs()) process.kill(pid, "SIGKILL");
  if (existsSync(ROOT) && readdirSync(ROOT).length > 0 && !existsSync(join(ROOT, MARKER))) {
    throw new Error(`refusing to wipe ${ROOT}: not created by this sandbox (no ${MARKER}); set LIVE_ROOT`);
  }
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of [ROOT, BIN, LOGS, WT_ROOT, CCX_HOME]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ROOT, MARKER), "");

  const real =
    sh("/bin/sh", ["-lc", "command -v claude"], { allowFail: true }).trim() || join(homedir(), ".local/bin/claude");
  writeFileSync(
    join(BIN, "claude-haiku"),
    `#!/bin/sh\n# desktop e2e: the real claude on haiku, explicit default permission mode.\nexec ${JSON.stringify(real)} --model haiku --permission-mode default "$@"\n`,
  );
  chmodSync(join(BIN, "claude-haiku"), 0o755);

  initRepo(REPO_DIR, "# notes\nScratch repo for the ccx desktop e2e.\n");
  mkdirSync(WORKSPACE_DIR, { recursive: true });
  initRepo(join(WORKSPACE_DIR, "api"), "# acme api\n");
  initRepo(join(WORKSPACE_DIR, "web"), "# acme web\n");
  writeFileSync(join(WORKSPACE_DIR, "NOTES.md"), "acme workspace: api/ and web/ are separate git repositories.\n");
}

/** Env of every process we start: ours minus Claude Code session markers, tmux and any ccx settings, plus the sandbox. */
function sandboxEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "TMUX" || k === "TMUX_PANE" || k === "CLAUDECODE" || k === "CLAUDE_PID" || k.startsWith("CCX_")) continue;
    // Per-process markers of the Claude Code running this test (tmux/env.ts SESSION_MARKERS); backend vars stay.
    if (
      /^CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|BRIDGE_SESSION_ID|SESSION_ATTENDED|CHILD_NOTES_DIR|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|STARTER_READS_FOLDER_SETTINGS)$/.test(
        k,
      )
    )
      continue;
    env[k] = v;
  }
  return {
    ...env,
    CCX_HOME,
    CCX_PORT: String(PORT),
    CCX_TAILSCALE: "off",
    CCX_TMUX_SOCKET: SOCKET,
    CCX_CLAUDE_BIN: join(BIN, "claude-haiku"),
    CCX_WORKTREE_ROOT: WT_ROOT,
  };
}

let daemon: ChildProcess | undefined;
let vite: ChildProcess | undefined;
let daemonRuns = 0;

function startGroup(cmd: string, args: string[], cwd: string, logName: string): ChildProcess {
  const out = openSync(join(LOGS, logName), "a");
  // detached = own process group, so stop() can kill the whole tree (bunx → vite, bun → daemon children).
  return spawn(cmd, args, { cwd, env: sandboxEnv(), stdio: ["ignore", out, out], detached: true });
}

function killGroup(p: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (!p?.pid) return;
  try {
    process.kill(-p.pid, signal);
  } catch {
    // already gone
  }
}

async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms: number) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(150);
  }
}

export function token(): string {
  const p = join(CCX_HOME, "token");
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "";
}

/** Daemon REST for assertions and evidence only; every action in the test goes through the UI. */
export async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${DAEMON_URL}${path}`, { headers: { authorization: `Bearer ${token()}` } });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return (await res.json()) as T;
}

export async function startDaemon(): Promise<{ pid: number; readyMs: number }> {
  daemonRuns++;
  const started = Date.now();
  daemon = startGroup("bun", [CLI, "daemon"], ROOT, `daemon-${daemonRuns}.log`);
  await until(
    "daemon gate open (GET /v1/state 200)",
    async () => {
      if (!token()) return false;
      try {
        return (await fetch(`${DAEMON_URL}/v1/state`, { headers: { authorization: `Bearer ${token()}` } })).ok;
      } catch {
        return false;
      }
    },
    30_000,
  );
  return { pid: daemon.pid ?? 0, readyMs: Date.now() - started };
}

/** Crash: SIGKILL the daemon (its process group), like the M2 recovery step. */
export async function killDaemon(): Promise<void> {
  const pid = daemon?.pid;
  killGroup(daemon, "SIGKILL");
  await until("daemon gone", () => !alive(pid), 10_000);
  daemon = undefined;
}

export async function startVite(): Promise<void> {
  const busy = await fetch(`http://localhost:${VITE_PORT}`).then(
    () => true,
    () => false,
  );
  if (busy) throw new Error(`port ${VITE_PORT} is in use; stop the other Vite dev server first`);
  vite = startGroup("bunx", ["vite", "--port", String(VITE_PORT), "--strictPort"], DESKTOP, "vite.log");
  await until(
    "vite dev server",
    () =>
      fetch(`http://localhost:${VITE_PORT}`).then(
        (r) => r.ok,
        () => false,
      ),
    60_000,
  );
}

export async function start(): Promise<void> {
  prepare();
  if (
    await fetch(`${DAEMON_URL}/v1/health`).then(
      () => true,
      () => false,
    )
  ) {
    throw new Error(`port ${PORT} already in use`);
  }
  const d = await startDaemon();
  log(`daemon pid ${d.pid} ready in ${d.readyMs} ms (root ${ROOT}, tmux -L ${SOCKET}, port ${PORT})`);
  await startVite();
  log(`vite dev on :${VITE_PORT} (proxy → ${DAEMON_URL})`);
}

/** Kills everything this sandbox started. Safe to call twice. */
export async function stop(): Promise<string[]> {
  const notes: string[] = [];
  if (process.env.LIVE_KEEP) {
    notes.push(`LIVE_KEEP: daemon ${daemon?.pid}, vite ${vite?.pid}, tmux -L ${SOCKET} left running`);
    return notes;
  }
  killGroup(vite, "SIGTERM");
  killGroup(daemon, "SIGTERM");
  await sleep(1500);
  killGroup(vite, "SIGKILL");
  killGroup(daemon, "SIGKILL");
  const procs = claudeProcs();
  tmux("kill-server");
  await sleep(1500);
  for (const pid of claudeProcs()) process.kill(pid, "SIGKILL");
  notes.push(`stopped vite ${vite?.pid}, daemon ${daemon?.pid}, tmux -L ${SOCKET} (${procs.length} claude processes)`);
  notes.push(`claude processes left: ${claudeProcs().length}`);
  vite = undefined;
  daemon = undefined;
  return notes;
}
