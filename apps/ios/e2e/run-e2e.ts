#!/usr/bin/env bun
/**
 * iOS end to end against a REAL sandbox daemon and REAL claude (docs/acceptance/ios.md).
 *
 *   bun apps/ios/e2e/run-e2e.ts            # daemon + thread, run CcxUITests/LiveDaemonE2ETests, verify, clean up
 *   bun apps/ios/e2e/run-e2e.ts --serve    # daemon + thread only; prints URL + token, Ctrl-C cleans up
 *
 * Isolation (same rules as scripts/acceptance/m2.ts):
 * - temp CCX_HOME, worktrees and a scratch git repo under $IOS_E2E_ROOT (default `$TMPDIR/ccx-ios-e2e`); wiped at
 *   start only if empty or carrying this script's `.ccx-ios-e2e` marker
 * - private tmux server `-L ccx-ios-e2e` (never `ccx`, never the default server)
 * - CCX_CLAUDE_BIN = wrapper exec'ing the real claude with `--model haiku --permission-mode default`; ccx hooks + MCP
 *   are injected per launch by the daemon, nothing is installed globally; the real HOME is kept (claude auth)
 * - daemon on 127.0.0.1:$IOS_E2E_PORT (default 47873), CCX_TAILSCALE=off; the simulator reaches it on 127.0.0.1
 * - URL, token, project, thread and codewords reach the UI test as TEST_RUNNER_CCX_E2E_* (never hardcoded)
 *
 * Every process started here is stopped at the end (xcodebuild, daemon, the private tmux server and the claude
 * processes it hosted), and the simulator is shut down. Nothing else is touched.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Subprocess, spawn, spawnSync } from "bun";

const REPO = resolve(import.meta.dir, "../../..");
const IOS = join(REPO, "apps/ios");
const CLI = join(REPO, "apps/daemon/src/cli/main.ts");
const ROOT = resolve(process.env.IOS_E2E_ROOT ?? join(tmpdir(), "ccx-ios-e2e"));
const MARKER = ".ccx-ios-e2e";
const SOCKET = process.env.IOS_E2E_TMUX_SOCKET ?? "ccx-ios-e2e";
const PORT = Number(process.env.IOS_E2E_PORT ?? 47873);
const SIMULATOR = process.env.IOS_E2E_SIMULATOR ?? "iPhone 17 Pro";
const DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer";
const CCX_HOME = join(ROOT, "ccx-home");
const BIN = join(ROOT, "bin");
const LOGS = join(ROOT, "logs");
const SHOTS = join(ROOT, "shots");
/** Reuse a DerivedData folder across runs (saves the SwiftTerm fetch + full build). */
const DERIVED_DATA = resolve(process.env.IOS_E2E_DERIVED_DATA ?? join(ROOT, "DerivedData"));
const LAUNCH_SETTINGS = join(CCX_HOME, "launch-settings.json");
const URL_BASE = `http://127.0.0.1:${PORT}`;
const SERVE = process.argv.includes("--serve");
const PROJECT_NAME = "ios-e2e";
const THREAD_TITLE = "phone e2e";

if (SOCKET === "ccx" || SOCKET === "default" || !SOCKET.startsWith("ccx-")) {
  throw new Error(`refusing tmux socket "${SOCKET}" (must be a dedicated ccx-* socket, never ccx)`);
}

const t0 = Date.now();
function log(msg: string): void {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${msg}`;
  console.log(line);
  if (existsSync(LOGS)) writeFileSync(join(LOGS, "run.log"), `${line}\n`, { flag: "a" });
}

const sleep = (ms: number) => Bun.sleep(ms);
async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 120_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(200);
  }
}

function sh(cmd: string[], opts: { cwd?: string; allowFail?: boolean; env?: Record<string, string> } = {}): string {
  const r = spawnSync(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe", env: opts.env ?? process.env });
  if (r.exitCode !== 0 && !opts.allowFail) throw new Error(`${cmd.join(" ")} → ${r.exitCode}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}
const tmux = (...a: string[]) => sh(["tmux", "-L", SOCKET, ...a], { allowFail: true });
const xcrun = (...a: string[]) => sh(["xcrun", ...a], { allowFail: true, env: { ...process.env, DEVELOPER_DIR } });

let token = "";
async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${URL_BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}
async function apiOk<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await api<T>(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
interface ThreadLite {
  id: string;
  title: string;
  status: string;
  awaitingTrust?: boolean;
  cwd?: string;
  worktreePath?: string;
}
const threads = async () => (await apiOk<{ threads: ThreadLite[] }>("GET", "/v1/state")).threads;

/** Real claude processes launched for this run: argv[0] is claude and argv carries our launch settings. */
function claudeProcs(): number[] {
  const pids: number[] = [];
  for (const line of sh(["ps", "-axww", "-o", "pid=,args="]).split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const argv0 = (m[2] ?? "").split(" ")[0] ?? "";
    const isClaude = basename(argv0) === "claude" || argv0.includes("/claude/versions/");
    if (isClaude && (m[2] ?? "").includes(LAUNCH_SETTINGS)) pids.push(Number(m[1]));
  }
  return pids;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- setup

function setup(): string {
  tmux("kill-server"); // stale server of an earlier run (dedicated socket: ours by construction)
  for (const pid of claudeProcs()) process.kill(pid, "SIGKILL");
  if (existsSync(ROOT) && readdirSync(ROOT).length > 0 && !existsSync(join(ROOT, MARKER))) {
    throw new Error(`refusing to wipe ${ROOT}: not created by this script (no ${MARKER})`);
  }
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of [ROOT, BIN, LOGS, SHOTS]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ROOT, MARKER), "");

  const real = sh(["/bin/sh", "-lc", "command -v claude"]).trim();
  if (!real) throw new Error("claude not found on the login PATH");
  writeFileSync(
    join(BIN, "claude-haiku"),
    `#!/bin/sh\n# iOS e2e: the real claude on haiku, explicit default permission mode.\nexec ${JSON.stringify(real)} --model haiku --permission-mode default "$@"\n`,
  );
  chmodSync(join(BIN, "claude-haiku"), 0o755);

  const repo = join(ROOT, PROJECT_NAME);
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => sh(["git", "-C", repo, ...a]);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "ios-e2e@example.invalid");
  git("config", "user.name", "ccx ios e2e");
  writeFileSync(join(repo, "README.md"), "# ios-e2e\nScratch repo for the ccx iOS end-to-end run.\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return repo;
}

let daemon: Subprocess | undefined;
async function startDaemon(): Promise<void> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "TMUX" || k === "TMUX_PANE" || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("CCX_"))
      continue;
    env[k] = v;
  }
  daemon = spawn(["bun", CLI, "daemon"], {
    cwd: ROOT,
    env: {
      ...env,
      CCX_HOME,
      CCX_PORT: String(PORT),
      CCX_TAILSCALE: "off",
      CCX_TMUX_SOCKET: SOCKET,
      CCX_CLAUDE_BIN: join(BIN, "claude-haiku"),
      CCX_WORKTREE_ROOT: join(ROOT, "wt"),
    },
    stdout: Bun.file(join(LOGS, "daemon.log")),
    stderr: Bun.file(join(LOGS, "daemon.err.log")),
  });
  await until(
    "daemon gate open",
    async () => {
      if (!token && existsSync(join(CCX_HOME, "token"))) token = readFileSync(join(CCX_HOME, "token"), "utf8").trim();
      if (!token) return false;
      try {
        return (await api("GET", "/v1/state")).status === 200;
      } catch {
        return false;
      }
    },
    30_000,
  );
}

/** Q12: trust is a human answer; here the script stands in for that one tap (like the M2 acceptance). */
let trustLoop = true;
async function trustResponder(): Promise<void> {
  while (trustLoop) {
    try {
      for (const t of await threads()) {
        if (t.awaitingTrust && (await api("POST", `/v1/threads/${t.id}/trust`)).status === 200) {
          log(`trust answered for ${t.id}`);
        }
      }
    } catch {
      // daemon stopping
    }
    await sleep(400);
  }
}

const word = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

// ---------------------------------------------------------------- xcodebuild

let xcode: Subprocess | undefined;
async function runUITest(env: Record<string, string>): Promise<number> {
  const result = join(ROOT, "e2e.xcresult");
  const args = [
    "xcodebuild",
    "-project",
    join(IOS, "Ccx.xcodeproj"),
    "-scheme",
    "Ccx",
    "-destination",
    `platform=iOS Simulator,name=${SIMULATOR}`,
    "-derivedDataPath",
    DERIVED_DATA,
    "-resultBundlePath",
    result,
    "-only-testing:CcxUITests/LiveDaemonE2ETests",
    "test",
  ];
  log(`$ ${args.join(" ")}`);
  const testEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) testEnv[`TEST_RUNNER_${k}`] = v;
  xcode = spawn(args, {
    cwd: IOS,
    env: { ...process.env, DEVELOPER_DIR, ...testEnv },
    stdout: Bun.file(join(LOGS, "xcodebuild.log")),
    stderr: Bun.file(join(LOGS, "xcodebuild.err.log")),
  });
  const code = await xcode.exited;
  xcode = undefined;
  const out = readFileSync(join(LOGS, "xcodebuild.log"), "utf8");
  for (const line of out.split("\n")) {
    if (/Test Case .*(passed|failed|skipped)|error: |\*\* TEST/.test(line)) log(`  xcodebuild: ${line.trim()}`);
  }
  return code;
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  const repo = setup();
  log(`root ${ROOT}, tmux -L ${SOCKET}, port ${PORT}`);
  if ((await fetch(`${URL_BASE}/v1/health`).catch(() => undefined)) !== undefined) {
    throw new Error(`port ${PORT} already in use`);
  }
  await startDaemon();
  log(`daemon pid ${daemon?.pid} ready`);
  void trustResponder();

  const project = (
    await apiOk<{ project: { id: string; name: string } }>("POST", "/v1/projects", {
      repoPath: repo,
      name: PROJECT_NAME,
    })
  ).project;
  const thread = (
    await apiOk<{ thread: ThreadLite }>("POST", "/v1/threads", {
      projectId: project.id,
      title: THREAD_TITLE,
      prompt: "Do not use any tools. Reply with exactly: READY",
    })
  ).thread;
  log(`project ${project.id}, thread ${thread.id}; waiting for the warm-up turn`);
  await until(
    "warm-up turn idle",
    async () => {
      const t = (await threads()).find((x) => x.id === thread.id);
      if (t?.status !== "idle") return false;
      const page = await apiOk<{ messages: { kind: string }[] }>("GET", `/v1/threads/${thread.id}/transcript`);
      return page.messages.some((m) => m.kind === "assistant_text");
    },
    180_000,
  );

  const env = {
    CCX_E2E_URL: URL_BASE,
    CCX_E2E_TOKEN: token,
    CCX_E2E_PROJECT: PROJECT_NAME,
    CCX_E2E_THREAD: THREAD_TITLE,
    CCX_E2E_WORD: word("PINEAPPLE"),
    CCX_E2E_PERM_WORD: word("PERMOK"),
    CCX_E2E_SHOTS: SHOTS,
  };

  if (SERVE) {
    log(`serving. Connect the app to ${URL_BASE} with token ${token}. Ctrl-C to stop and clean up.`);
    await new Promise<void>((done) => process.once("SIGINT", () => done()));
    return 0;
  }

  const code = await runUITest(env);
  const t = (await threads()).find((x) => x.id === thread.id);
  const cwd = t?.cwd ?? t?.worktreePath ?? "";
  const perm = existsSync(join(cwd, "perm.txt")) ? readFileSync(join(cwd, "perm.txt"), "utf8").trim() : "<missing>";
  const permOk = perm === env.CCX_E2E_PERM_WORD;
  log(`perm.txt in ${cwd}: "${perm}" (${permOk ? "matches" : "DOES NOT match"} ${env.CCX_E2E_PERM_WORD})`);
  const page = await apiOk<{ messages: { kind: string; text?: string; name?: string }[] }>(
    "GET",
    `/v1/threads/${thread.id}/transcript`,
  );
  const replied = page.messages.some((m) => m.kind === "assistant_text" && m.text?.includes(env.CCX_E2E_WORD));
  log(`transcript: ${page.messages.length} messages, reply with ${env.CCX_E2E_WORD}: ${replied}`);
  const shots = existsSync(SHOTS) ? readdirSync(SHOTS).filter((f) => f.endsWith(".png")) : [];
  for (const f of shots) cpSync(join(SHOTS, f), join(IOS, "screenshots", f));
  log(`copied ${shots.length} screenshots to apps/ios/screenshots/: ${shots.join(" ")}`);
  return code === 0 && permOk && replied ? 0 : 1;
}

async function cleanup(): Promise<void> {
  trustLoop = false;
  xcode?.kill("SIGTERM");
  if (daemon && alive(daemon.pid)) {
    daemon.kill("SIGTERM");
    await until("daemon stopped", () => !alive(daemon?.pid ?? 0), 10_000).catch(() => daemon?.kill("SIGKILL"));
  }
  const procs = claudeProcs();
  tmux("kill-server");
  await until("claude processes gone", () => procs.every((p) => !alive(p)), 10_000).catch(() => {
    for (const p of procs) if (alive(p)) process.kill(p, "SIGKILL");
  });
  log(`stopped daemon and tmux -L ${SOCKET} (${procs.length} claude); claude left: ${claudeProcs().length}`);
  const booted = xcrun("simctl", "list", "devices", "booted");
  let shut = 0;
  for (const m of booted.matchAll(/\(([0-9A-F-]{36})\) \(Booted\)/g)) {
    if (m[1] && booted.includes(`${SIMULATOR} (${m[1]})`)) {
      xcrun("simctl", "shutdown", m[1]);
      shut++;
      log(`simulator ${SIMULATOR} (${m[1]}) shut down`);
    }
  }
  if (shut === 0) log(`no booted ${SIMULATOR} simulator left to shut down`);
}

let code = 1;
try {
  code = await main();
} catch (err) {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  await cleanup();
  log(code === 0 ? "iOS e2e: PASS" : "iOS e2e: FAIL");
  log(`logs: ${LOGS}`);
}
process.exit(code);
