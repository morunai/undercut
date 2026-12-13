#!/usr/bin/env bun
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
/**
 * SPEC §9 M2 acceptance against a REAL daemon and the REAL `claude` (docs/acceptance/m2.md).
 *
 *   bun scripts/acceptance/m2.ts [--keep] [--only a,b,e,c,d]
 *
 * Isolation:
 * - temp CCX_HOME, worktrees and scratch git repos under $ACCEPT_ROOT
 *   (default `$TMPDIR/ccx-accept`); the directory is wiped at start, but only if it is empty or carries the
 *   `.ccx-accept` marker this script leaves in it
 * - dedicated tmux server `-L ccx-accept` (never `ccx`, never the default server)
 * - the real HOME is kept (claude needs its auth); ccx hooks + MCP are injected per launch by the daemon
 *   (`--settings` / `--mcp-config`), nothing is installed globally
 * - CCX_CLAUDE_BIN is a wrapper that execs the real claude with `--model haiku --permission-mode default`
 * - a project-level `.claude/settings.json` in the scratch repos adds timing hooks that log when a hook fires
 *   (used to measure hook → `ccx watch` latency)
 *
 * Steps: a) 2 projects, 5 threads (one API fork), status in `ccx watch --json` ≤ 1 s after the hook fires;
 * b) subagent + background bash agent rows; e) permission via API, and TUI answer without a decision;
 * c) recovery after `tmux kill-server` + `kill -9` daemon: lazy placeholders, zero claude, open → resume;
 * d) TUI `/branch` auto-detection.
 *
 * Every process this script starts is killed at the end (daemon, watch, the ccx-accept tmux server and the
 * claude processes it hosted). Nothing else is touched.
 */
import { type Subprocess, spawn, spawnSync } from "bun";
import type {
  Agent,
  Event,
  PermissionRequest,
  Project,
  Session,
  StateSnapshot,
  Thread,
  TranscriptPage,
} from "../../packages/protocol/src/index";

// ---------------------------------------------------------------- config

const REPO = resolve(import.meta.dir, "../..");
const CLI = join(REPO, "apps/daemon/src/cli/main.ts");
const ROOT = resolve(process.env.ACCEPT_ROOT ?? join(tmpdir(), "ccx-accept"));
/** Left in ROOT so a later run only ever wipes a directory this script created. */
const ROOT_MARKER = ".ccx-accept";
const SOCKET = process.env.ACCEPT_TMUX_SOCKET ?? "ccx-accept";
const PORT = Number(process.env.ACCEPT_PORT ?? 47871);
const CCX_HOME = join(ROOT, "ccx-home");
const WT_ROOT = join(ROOT, "wt");
const BIN = join(ROOT, "bin");
const LOGS = join(ROOT, "logs");
const HOOK_LOG = join(LOGS, "hook-times.log");
const LAUNCH_SETTINGS = join(CCX_HOME, "launch-settings.json");
const URL_BASE = `http://127.0.0.1:${PORT}`;
const TURN_MS = 120_000;
const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const onlyArg = args[args.indexOf("--only") + 1];
const ONLY = args.includes("--only") && onlyArg ? new Set(onlyArg.split(",")) : undefined;

if (SOCKET === "ccx" || SOCKET === "default" || !SOCKET.startsWith("ccx-")) {
  throw new Error(`refusing tmux socket "${SOCKET}" (must be a dedicated ccx-* socket, never ccx)`);
}

// ---------------------------------------------------------------- reporting

interface StepResult {
  step: string;
  pass: boolean;
  evidence: string[];
  error?: string;
  ms: number;
}
const results: StepResult[] = [];
const t0 = Date.now();
function log(msg: string): void {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${msg}`;
  console.log(line);
  writeFileSync(join(LOGS, "run.log"), `${line}\n`, { flag: "a" });
}
class Fail extends Error {}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Fail(msg);
}

async function step(name: string, fn: (ev: string[]) => Promise<void>): Promise<void> {
  const key = name.slice(0, 1);
  if (ONLY && !ONLY.has(key)) return;
  const ev: string[] = [];
  const start = Date.now();
  log(`=== step ${name}`);
  try {
    await fn(ev);
    results.push({ step: name, pass: true, evidence: ev, ms: Date.now() - start });
    log(`=== step ${name}: PASS`);
  } catch (err) {
    const error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    results.push({ step: name, pass: false, evidence: ev, error, ms: Date.now() - start });
    log(`=== step ${name}: FAIL ${error}`);
  }
  for (const e of ev) log(`  · ${e}`);
}

// ---------------------------------------------------------------- helpers

const sleep = (ms: number) => Bun.sleep(ms);

async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = TURN_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Fail(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(150);
  }
}

function sh(cmd: string[], opts: { cwd?: string; allowFail?: boolean } = {}): string {
  const r = spawnSync(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0 && !opts.allowFail) {
    throw new Error(`${cmd.join(" ")} → ${r.exitCode}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}
const tmux = (...a: string[]) => sh(["tmux", "-L", SOCKET, ...a], { allowFail: true });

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
  if (r.status >= 300) throw new Fail(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const state = () => apiOk<StateSnapshot>("GET", "/v1/state");
async function thread(id: string): Promise<Thread> {
  const t = (await state()).threads.find((x) => x.id === id);
  if (!t) throw new Fail(`thread ${id} missing`);
  return t;
}

/** POST …/prompt, retried while the gate refuses (409: busy, dialog on screen, permission pending). */
async function prompt(id: string, text: string, asCommand = false): Promise<string> {
  let last = "";
  for (let i = 0; i < 80; i++) {
    const r = await api<{ ok?: boolean; delivery?: string; error?: { message: string } }>(
      "POST",
      `/v1/threads/${id}/prompt`,
      { text, ...(asCommand ? { asCommand: true } : {}) },
    );
    if (r.status === 200) return r.body.delivery ?? "?";
    last = `${r.status} ${JSON.stringify(r.body)}`;
    if (r.status !== 409) break;
    await sleep(500);
  }
  throw new Fail(`prompt to ${id} refused: ${last}`);
}

const capture = (paneOrWindow: string) => tmux("capture-pane", "-p", "-t", paneOrWindow, "-S", "-60");

// ---------------------------------------------------------------- processes we own

/** Real claude processes launched for this run: argv[0] is claude and argv carries our launch settings. */
function claudeProcs(): { pid: number; ppid: number; args: string }[] {
  const out = sh(["ps", "-axww", "-o", "pid=,ppid=,args="]);
  const procs: { pid: number; ppid: number; args: string }[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const argv0 = (m[3] ?? "").split(" ")[0] ?? "";
    const isClaude = basename(argv0) === "claude" || argv0.includes("/claude/versions/");
    if (isClaude && (m[3] ?? "").includes(LAUNCH_SETTINGS)) {
      procs.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] ?? "" });
    }
  }
  return procs;
}
function panes(): { window: string; paneId: string; pid: number; cmd: string; dead: boolean }[] {
  return tmux(
    "list-panes",
    "-a",
    "-F",
    "#{window_name}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_dead}",
  )
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [window = "", paneId = "", pid = "0", cmd = "", dead = "0"] = l.split("\t");
      return { window, paneId, pid: Number(pid), cmd, dead: dead === "1" };
    })
    .filter((p) => p.window !== "_ccx"); // TMUX_PLACEHOLDER_WINDOW: keeps the session alive, never a thread
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let daemon: Subprocess | undefined;
let daemonRuns = 0;
async function startDaemon(): Promise<{ pid: number; readyMs: number; out: string }> {
  daemonRuns++;
  const logPath = join(LOGS, `daemon-${daemonRuns}.log`);
  const started = Date.now();
  daemon = spawn(["bun", CLI, "daemon"], {
    cwd: ROOT,
    env: daemonEnv(),
    stdout: Bun.file(logPath),
    stderr: Bun.file(join(LOGS, `daemon-${daemonRuns}.err.log`)),
  });
  // Gate open = /v1/state answers 200 (recovery done).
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
  const readyMs = Date.now() - started;
  await sleep(200);
  return { pid: daemon.pid, readyMs, out: existsSync(logPath) ? readFileSync(logPath, "utf8") : "" };
}
function daemonEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "TMUX" || k === "TMUX_PANE" || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("CCX_"))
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

// ---------------------------------------------------------------- ccx watch --json

interface Seen {
  at: number;
  event: Event;
}
const seen: Seen[] = [];
let watcher: Subprocess<"ignore", "pipe", "pipe"> | undefined;
function startWatch(): void {
  watcher = spawn(["bun", CLI, "watch", "--json"], {
    cwd: ROOT,
    env: { ...daemonEnv(), CCX_DAEMON_URL: URL_BASE },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let buf = "";
  void (async () => {
    for await (const chunk of watcher.stdout) {
      const at = Date.now();
      buf += decoder.decode(chunk, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as Event;
          seen.push({ at, event });
          writeFileSync(join(LOGS, "watch.jsonl"), `${JSON.stringify({ at, event })}\n`, { flag: "a" });
        } catch {
          // not JSON
        }
      }
    }
  })();
  void (async () => {
    for await (const chunk of watcher.stderr) writeFileSync(join(LOGS, "watch.err.log"), chunk, { flag: "a" });
  })();
}

// ---------------------------------------------------------------- hook timing

interface HookTime {
  ts: number;
  event: string;
  threadId: string;
}
function hookTimes(): HookTime[] {
  if (!existsSync(HOOK_LOG)) return [];
  return readFileSync(HOOK_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [ts = "0", event = "", threadId = ""] = l.split(" ");
      return { ts: Number(ts), event, threadId };
    });
}
const EXPECT: Record<string, string> = { UserPromptSubmit: "working", Stop: "idle", PermissionRequest: "needs_input" };
interface Latency {
  event: string;
  threadId: string;
  ms: number;
}
/** For each timing-hook firing, the first matching thread.status seen by `ccx watch` at or after it. */
function latencies(since: number): { matched: Latency[]; unmatched: HookTime[] } {
  const matched: Latency[] = [];
  const unmatched: HookTime[] = [];
  const used = new Set<Seen>();
  for (const h of hookTimes().filter((x) => x.ts >= since && EXPECT[x.event])) {
    const hit = seen.find(
      (s) =>
        !used.has(s) &&
        s.at >= h.ts - 1500 &&
        s.event.type === "thread.status" &&
        s.event.threadId === h.threadId &&
        (s.event.payload as { status: string }).status === EXPECT[h.event],
    );
    if (hit && hit.at - h.ts < 10_000) {
      used.add(hit);
      matched.push({ event: h.event, threadId: h.threadId, ms: hit.at - h.ts });
    } else unmatched.push(h);
  }
  return { matched, unmatched };
}
function summarize(ls: Latency[]): string {
  if (ls.length === 0) return "n=0";
  const ms = ls.map((l) => l.ms).sort((a, b) => a - b);
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))];
  return `n=${ms.length} min=${ms[0]}ms p50=${pct(50)}ms p95=${pct(95)}ms max=${ms.at(-1)}ms`;
}

// ---------------------------------------------------------------- trust (Q12: the human action, via API)

let trustAnswers = 0;
let trustLoop = true;
async function trustResponder(): Promise<void> {
  while (trustLoop) {
    try {
      if (daemon && token) {
        const s = await api<StateSnapshot>("GET", "/v1/state");
        for (const t of s.status === 200 ? s.body.threads : []) {
          if (!t.awaitingTrust) continue;
          const r = await api("POST", `/v1/threads/${t.id}/trust`);
          if (r.status === 200) {
            trustAnswers++;
            log(`trust answered for ${t.id} (${t.title})`);
          }
        }
      }
    } catch {
      // daemon restarting
    }
    await sleep(400);
  }
}

// ---------------------------------------------------------------- scratch setup

function git(cwd: string, ...a: string[]): void {
  sh(["git", "-C", cwd, ...a]);
}
function setup(): { repoA: string; repoB: string } {
  // Stale server from an earlier run of this script (dedicated socket: ours by construction).
  tmux("kill-server");
  for (const p of claudeProcs()) process.kill(p.pid, "SIGKILL");
  if (existsSync(ROOT) && readdirSync(ROOT).length > 0 && !existsSync(join(ROOT, ROOT_MARKER))) {
    throw new Fail(
      `refusing to wipe ${ROOT}: not created by this script (no ${ROOT_MARKER}); pick another ACCEPT_ROOT`,
    );
  }
  rmSync(ROOT, { recursive: true, force: true });
  for (const d of [ROOT, BIN, LOGS, WT_ROOT]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ROOT, ROOT_MARKER), "");

  const real = sh(["/bin/sh", "-lc", "command -v claude"]).trim() || join(homedir(), ".local/bin/claude");
  writeFileSync(
    join(BIN, "claude-haiku"),
    `#!/bin/sh\n# M2 acceptance: the real claude on haiku, explicit default permission mode.\nexec ${JSON.stringify(real)} --model haiku --permission-mode default "$@"\n`,
  );
  chmodSync(join(BIN, "claude-haiku"), 0o755);
  writeFileSync(
    join(BIN, "hooktime.sh"),
    [
      "#!/bin/sh",
      `ts=$(/usr/bin/perl -MTime::HiRes=time -e 'printf("%d", time()*1000)')`,
      "cat >/dev/null",
      `printf '%s %s %s\\n' "$ts" "$1" "\${CCX_THREAD_ID:-none}" >> ${JSON.stringify(HOOK_LOG)}`,
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(BIN, "hooktime.sh"), 0o755);

  const timing = (ev: string) => [{ hooks: [{ type: "command", command: `${join(BIN, "hooktime.sh")} ${ev}` }] }];
  const projectSettings = JSON.stringify(
    {
      hooks: {
        SessionStart: timing("SessionStart"),
        UserPromptSubmit: timing("UserPromptSubmit"),
        Stop: timing("Stop"),
        PermissionRequest: [{ matcher: "*", ...timing("PermissionRequest")[0] }],
      },
    },
    null,
    2,
  );
  const repo = (name: string) => {
    const dir = join(ROOT, name);
    mkdirSync(join(dir, ".claude"), { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "accept@example.invalid");
    git(dir, "config", "user.name", "ccx acceptance");
    writeFileSync(join(dir, "README.md"), `# ${name}\nScratch repo for the ccx M2 acceptance run.\n`);
    writeFileSync(join(dir, ".claude/settings.json"), `${projectSettings}\n`);
    git(dir, "add", "-f", "README.md", ".claude/settings.json");
    git(dir, "commit", "-q", "-m", "init");
    return dir;
  };
  return { repoA: repo("alpha"), repoB: repo("beta") };
}

// ---------------------------------------------------------------- scenario state

const codewords = new Map<string, string>(); // threadId → latest codeword
const word = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

async function waitIdleAfterTurn(id: string, since: number, what: string): Promise<void> {
  await until(`${what}: Stop hook for ${id}`, () =>
    hookTimes().some((h) => h.event === "Stop" && h.threadId === id && h.ts >= since),
  );
  await until(`${what}: ${id} idle`, async () => (await thread(id)).status === "idle", 15_000);
}

async function lastAssistantText(id: string): Promise<string> {
  const page = await apiOk<TranscriptPage>("GET", `/v1/threads/${id}/transcript?limit=50`);
  const texts = page.messages.filter((m) => m.kind === "assistant_text").map((m) => (m as { text: string }).text);
  return texts.at(-1) ?? "";
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  const { repoA, repoB } = setup();
  log(`root ${ROOT}, tmux -L ${SOCKET}, port ${PORT}`);
  if ((await fetch(`${URL_BASE}/v1/health`).catch(() => undefined)) !== undefined) {
    throw new Error(`port ${PORT} already in use`);
  }
  const d1 = await startDaemon();
  log(`daemon pid ${d1.pid} ready in ${d1.readyMs} ms: ${d1.out.trim().replace(/\n/g, " | ")}`);
  startWatch();
  await until("watch snapshot", () => seen.some((s) => s.event.type === "snapshot"), 15_000);
  void trustResponder();

  const ids: Record<"a1" | "a2" | "b1" | "b2" | "f", string> = { a1: "", a2: "", b1: "", b2: "", f: "" };

  // ------------------------------------------------------------ a
  await step("a) 2 projects, 5 threads (1 API fork), status in `ccx watch` ≤ 1 s", async (ev) => {
    const since = Date.now();
    const pa = (await apiOk<{ project: Project }>("POST", "/v1/projects", { repoPath: repoA })).project;
    const pb = (await apiOk<{ project: Project }>("POST", "/v1/projects", { repoPath: repoB, name: "Beta" })).project;
    ev.push(`projects ${pa.id} "${pa.name}", ${pb.id} "${pb.name}"`);
    const mk = async (projectId: string, title: string) => {
      const cw = word(title.toUpperCase().replace(/[^A-Z]/g, ""));
      const t = (
        await apiOk<{ thread: Thread }>("POST", "/v1/threads", {
          projectId,
          title,
          prompt: `Remember this codeword: ${cw}. Do not use any tools. Reply with exactly: OK`,
        })
      ).thread;
      codewords.set(t.id, cw);
      return t.id;
    };
    ids.a1 = await mk(pa.id, "alpha one");
    ids.a2 = await mk(pa.id, "alpha two");
    ids.b1 = await mk(pb.id, "beta one");
    ids.b2 = await mk(pb.id, "beta two");
    ev.push(`created 4 threads: ${Object.values(ids).filter(Boolean).join(" ")}`);
    for (const id of [ids.a1, ids.a2, ids.b1, ids.b2]) await waitIdleAfterTurn(id, since, "first turn");

    // Fork of alpha one via the API (D4: --resume <active> --fork-session --session-id <pre-assigned>).
    const parent = await thread(ids.a1);
    check(parent.activeSessionId, "alpha one has no activeSessionId after its first turn");
    const fcw = word("FORK");
    const forkSince = Date.now();
    const fork = (
      await apiOk<{ thread: Thread }>("POST", `/v1/threads/${ids.a1}/fork`, {
        title: "alpha one fork",
        prompt: `This is a fork. The new codeword is ${fcw}; it replaces the earlier one. Do not use any tools. Reply with exactly: OK`,
      })
    ).thread;
    ids.f = fork.id;
    codewords.set(fork.id, fcw);
    check(fork.kind === "fork" && fork.parentThreadId === ids.a1, "fork is not a child of alpha one");
    check(fork.pendingSessionId, "fork has no pre-assigned session id");
    ev.push(`fork ${fork.id} of ${ids.a1}, pendingSessionId ${fork.pendingSessionId}`);
    await waitIdleAfterTurn(fork.id, forkSince, "fork first turn");
    const f = await until("fork confirmed (activeSessionId = pending id)", async () => {
      const t = await thread(ids.f);
      return t.activeSessionId === fork.pendingSessionId && !t.pendingSessionId ? t : undefined;
    });
    const fp = await until(
      "fork point detected (D6)",
      async () => {
        const t = await thread(ids.f);
        return t.forkPointMessageUuid ? t : undefined;
      },
      30_000,
    ).catch(() => undefined);
    ev.push(
      `fork session ${f.activeSessionId} confirmed; forkPointMessageUuid=${fp?.forkPointMessageUuid ?? "(not set)"} msg #${fp?.forkPointMessageIndex ?? "?"}`,
    );
    ev.push(`trust dialogs answered through POST /v1/threads/:id/trust so far: ${trustAnswers}`);
    const s = await state();
    check(s.projects.length === 2, `expected 2 projects, got ${s.projects.length}`);
    check(s.threads.length === 5, `expected 5 threads, got ${s.threads.length}`);
    const sess = s.sessions.find((x: Session) => x.id === f.activeSessionId);
    ev.push(
      `fork session lineage: parentSessionId=${sess?.parentSessionId ?? "-"} via=${sess?.parentVia ?? "-"} (parent active ${parent.activeSessionId})`,
    );

    const { matched, unmatched } = latencies(since);
    ev.push(`hook → watch latency ${summarize(matched)}`);
    for (const e of ["UserPromptSubmit", "Stop"]) ev.push(`  ${e}: ${summarize(matched.filter((m) => m.event === e))}`);
    if (unmatched.length) ev.push(`unmatched hook firings: ${JSON.stringify(unmatched)}`);
    check(matched.length >= 10, `expected ≥ 10 measured status changes, got ${matched.length}`);
    const slow = matched.filter((m) => m.ms > 1000);
    check(slow.length === 0, `status changes slower than 1 s: ${JSON.stringify(slow)}`);
    check(unmatched.length === 0, "some hook firings never produced a status change in `ccx watch`");
  });

  // ------------------------------------------------------------ b
  await step("b) agent rows: subagent + background bash", async (ev) => {
    const id = ids.a2;
    check(id, "needs step a");
    const since = Date.now();
    // Bash needs a permission in default mode: allow it through the API (any authenticated client, H2).
    let allowed = 0;
    let stop = false;
    const allower = (async () => {
      while (!stop) {
        const s = await state().catch(() => undefined);
        for (const p of s?.permissions.filter((x: PermissionRequest) => x.threadId === id && x.status === "pending") ??
          []) {
          const r = await api("POST", `/v1/permissions/${p.id}`, {
            decision: "allow",
            threadId: id,
            inputDigest: p.inputDigest,
          });
          if (r.status === 200) {
            allowed++;
            log(`allowed ${p.toolName} ${JSON.stringify(p.toolInput).slice(0, 120)}`);
          }
        }
        await sleep(300);
      }
    })();
    await prompt(
      id,
      "In ONE message, make these two tool calls in parallel: " +
        "(1) the Agent tool with subagent_type general-purpose, description 'pong', and prompt 'Reply with the single word PONG. Do not use tools.'; " +
        "(2) the Bash tool with run_in_background set to true and command: sleep 6; echo BG_DONE. " +
        "After the subagent returns, end your turn by replying: WAITING. Do not poll the background command.",
    );
    const rows = await until("subagent and shell agent rows", async () => {
      const a = (await state()).agents.filter((x: Agent) => x.threadId === id);
      return a.some((x) => x.kind === "subagent") && a.some((x) => x.kind === "shell") ? a : undefined;
    });
    for (const r of rows) ev.push(`row ${r.kind} ${r.id} "${r.label}" status=${r.status}`);
    const started = seen.filter(
      (s) => s.event.type === "agent.started" && s.event.threadId === id && s.at >= since,
    ).length;
    ev.push(`agent.started events seen by watch: ${started}`);
    const closed = await until(
      "both rows closed",
      async () => {
        const a = (await state()).agents.filter((x: Agent) => x.threadId === id);
        const open = a.filter((x) => x.status === "starting" || x.status === "running");
        return a.length >= 2 && open.length === 0 ? a : undefined;
      },
      TURN_MS,
    );
    for (const r of closed) {
      ev.push(
        `closed ${r.kind} ${r.id} status=${r.status} ${r.endedAt ? `after ${((r.endedAt - r.startedAt) / 1000).toFixed(1)}s` : ""} ${r.agentId ? `agentId=${r.agentId}` : ""}${r.backgroundTaskId ? ` taskId=${r.backgroundTaskId}` : ""}`,
      );
    }
    const ended = seen.filter((s) => s.event.type === "agent.ended" && s.event.threadId === id && s.at >= since);
    ev.push(`agent.ended events seen by watch: ${ended.length}; permissions allowed via API: ${allowed}`);
    check(
      closed.filter((r) => r.kind === "subagent").every((r) => r.status === "done"),
      "subagent row not done",
    );
    check(
      closed.filter((r) => r.kind === "shell").every((r) => r.status === "done"),
      "shell row not done",
    );
    await until("thread idle", async () => (await thread(id)).status === "idle", TURN_MS);
    stop = true;
    await allower;
  });

  // ------------------------------------------------------------ e
  await step("e) permission: API allow, then TUI answer without a decision", async (ev) => {
    const id = ids.b2;
    check(id, "needs step a");
    const t = await thread(id);
    ev.push(`thread ${id} permissionMode=${t.permissionMode ?? "(unset)"}`);
    const wt = t.worktreePath;

    // Case 1: decision through the API.
    const s1 = Date.now();
    await prompt(id, "Use the Bash tool to run exactly this command and nothing else: echo PERM_ONE > perm1.txt");
    const p1 = await until("permission card 1", async () =>
      (await state()).permissions.find((p: PermissionRequest) => p.threadId === id && p.status === "pending"),
    );
    const fired = hookTimes().find((h) => h.event === "PermissionRequest" && h.threadId === id && h.ts >= s1);
    const req = seen.find((s) => s.event.type === "permission.requested" && s.event.threadId === id && s.at >= s1 - 50);
    ev.push(
      `card ${p1.id} ${p1.toolName} ${JSON.stringify(p1.toolInput)} mode=${p1.permissionMode} toolUseId=${p1.toolUseId ?? "-"}` +
        (fired && req ? ` (hook → permission.requested in watch: ${req.at - fired.ts} ms)` : ""),
    );
    check(p1.toolName === "Bash", "card 1 is not Bash");
    await until(
      "TUI prompt on screen in parallel (D14)",
      () => /Do you want to proceed\?/.test(capture(t.tmuxPaneId ?? id)),
      15_000,
    );
    const dec = await api<{ permission: PermissionRequest }>("POST", `/v1/permissions/${p1.id}`, {
      decision: "allow",
      threadId: id,
      inputDigest: p1.inputDigest,
    });
    check(dec.status === 200, `decide → ${dec.status} ${JSON.stringify(dec.body)}`);
    await until("perm1.txt written", () => existsSync(join(wt, "perm1.txt")), 60_000);
    ev.push(`perm1.txt = ${JSON.stringify(readFileSync(join(wt, "perm1.txt"), "utf8").trim())}`);
    await until(
      "TUI shows the hook decision",
      () => /Allowed by PermissionRequest hook/.test(capture(t.tmuxPaneId ?? id)),
      10_000,
    )
      .then(() => ev.push('TUI shows "Allowed by PermissionRequest hook"'))
      .catch(() => ev.push("(TUI line 'Allowed by PermissionRequest hook' not captured)"));
    const again = await api("POST", `/v1/permissions/${p1.id}`, {
      decision: "deny",
      threadId: id,
      inputDigest: p1.inputDigest,
    });
    ev.push(`second decision on the same card → ${again.status} (one-shot)`);
    check(again.status === 409 || again.status === 410, "second decision was not refused");
    await waitIdleAfterTurn(id, s1, "permission case 1");

    // Case 2: nobody decides; the TUI prompt is still answerable (first answer wins).
    const s2 = Date.now();
    await prompt(id, "Use the Bash tool to run exactly this command and nothing else: echo PERM_TWO > perm2.txt");
    const p2 = await until("permission card 2", async () =>
      (await state()).permissions.find((p: PermissionRequest) => p.threadId === id && p.status === "pending"),
    );
    const pane = (await thread(id)).tmuxPaneId ?? id;
    await until("TUI permission prompt", () => /Do you want to proceed\?/.test(capture(pane)), 15_000);
    await sleep(1500); // nobody answers through the API
    const screen = capture(pane);
    check(/❯\s*1\.\s*Yes/.test(screen), `"1. Yes" is not the selected option:\n${screen}`);
    tmux("send-keys", "-t", pane, "Enter");
    ev.push(`card ${p2.id} left undecided; pressed Enter on "1. Yes" in the TUI after ${Date.now() - s2} ms`);
    await until("perm2.txt written", () => existsSync(join(wt, "perm2.txt")), 60_000);
    ev.push(`perm2.txt = ${JSON.stringify(readFileSync(join(wt, "perm2.txt"), "utf8").trim())}`);
    const resolved = await until(
      "card 2 no longer pending",
      () =>
        seen.find(
          (s) =>
            s.event.type === "permission.resolved" &&
            (s.event.payload as { permission: PermissionRequest }).permission.id === p2.id,
        ),
      30_000,
    );
    const pr = (resolved.event.payload as { permission: PermissionRequest }).permission;
    ev.push(`card 2 resolved as ${pr.status} (decidedBy=${pr.decidedBy ?? "-"})`);
    check(pr.status !== "allowed" || pr.decidedBy === "terminal", "card 2 was decided by someone other than the TUI");
    await waitIdleAfterTurn(id, s2, "permission case 2");
  });

  // ------------------------------------------------------------ c
  await step("c) recovery: tmux kill-server + kill -9 daemon + restart → lazy, then open → resume", async (ev) => {
    check(ids.f, "needs step a");
    const before = await state();
    const tree = new Map(before.threads.map((t) => [t.id, t]));
    check(before.threads.length === 5, `expected 5 threads before the crash, got ${before.threads.length}`);
    const oldClaude = claudeProcs();
    ev.push(`before: ${before.threads.length} threads, ${oldClaude.length} claude processes, ${panes().length} panes`);

    // Crash.
    tmux("kill-server");
    const killedAt = Date.now();
    await until("old claude processes gone", () => oldClaude.every((p) => !alive(p.pid)), 15_000).catch(() => {
      const left = oldClaude.filter((p) => alive(p.pid));
      ev.push(`claude survived kill-server (SIGKILLed by the script): ${left.map((p) => p.pid).join(" ")}`);
      for (const p of left) process.kill(p.pid, "SIGKILL");
    });
    ev.push(`all ${oldClaude.length} claude processes exited ${Date.now() - killedAt} ms after kill-server`);
    const oldPid = daemon?.pid ?? 0;
    process.kill(oldPid, "SIGKILL");
    await until("daemon dead", () => !alive(oldPid), 5000);
    ev.push(`daemon ${oldPid} killed with SIGKILL`);

    const d = await startDaemon();
    ev.push(`daemon restarted (pid ${d.pid}) ready in ${d.readyMs} ms: ${d.out.trim().split("\n").at(-1)}`);

    const after = await state();
    check(after.threads.length === 5, `expected 5 threads after recovery, got ${after.threads.length}`);
    for (const t of after.threads) {
      const b = tree.get(t.id);
      check(b, `unknown thread ${t.id} after recovery`);
      check(b.parentThreadId === t.parentThreadId, `parent of ${t.id} changed`);
      check(b.activeSessionId === t.activeSessionId, `activeSessionId of ${t.id} changed`);
      check(t.status === "dormant", `${t.id} is ${t.status}, expected dormant`);
    }
    check(after.threads.find((t) => t.id === ids.f)?.parentThreadId === ids.a1, "fork tree lost");
    ev.push(`5 threads back, fork ${ids.f} still under ${ids.a1}, all dormant, activeSessionIds unchanged`);
    const ps = panes();
    check(
      ps
        .map((p) => p.window)
        .sort()
        .join() ===
        after.threads
          .map((t) => t.id)
          .sort()
          .join(),
      `windows ${ps.map((p) => p.window).join()} ≠ threads`,
    );
    await until(
      "placeholders printed their line",
      () => ps.every((p) => /waiting for tab to open/.test(capture(p.paneId))),
      10_000,
    );
    await sleep(3000);
    const zero = claudeProcs();
    check(zero.length === 0, `claude processes after recovery: ${JSON.stringify(zero)}`);
    ev.push(
      `${ps.length} windows recreated as placeholders (${[...new Set(ps.map((p) => p.cmd))].join(",")}); claude processes 3 s later: 0`,
    );
    const interrupted = after.agents.filter((a: Agent) => a.status === "interrupted").length;
    ev.push(`agents interrupted by recovery: ${interrupted}`);

    // Open each thread: exactly one claude per opened thread, resuming its activeSessionId; ask the codeword.
    const order = [ids.a1, ids.a2, ids.b1, ids.b2, ids.f];
    for (const [i, id] of order.entries()) {
      const t = tree.get(id) as Thread;
      const openedAt = Date.now();
      await apiOk("POST", `/v1/threads/${id}/open`);
      await apiOk("POST", `/v1/threads/${id}/open`); // second open is a no-op (single release, D29.4)
      const procs = await until(`claude for ${id}`, () => {
        const p = claudeProcs();
        return p.length === i + 1 ? p : undefined;
      });
      const mine = procs.filter((p) => p.args.includes(`--resume ${t.activeSessionId}`));
      check(mine.length === 1, `expected one claude resuming ${t.activeSessionId}, got ${JSON.stringify(mine)}`);
      check(!mine[0]?.args.includes("--fork-session"), "resume relaunched the fork");
      const ss = await until(`SessionStart hook of the resumed claude in ${id}`, () =>
        hookTimes().find((h) => h.event === "SessionStart" && h.threadId === id && h.ts >= openedAt),
      );
      const resumedMs = ss.ts - openedAt;
      await until(`${id} idle after resume`, async () => (await thread(id)).status === "idle", 60_000);
      await sleep(3000);
      check(claudeProcs().length === i + 1, `claude count drifted after opening ${id}`);
      const asked = Date.now();
      await prompt(id, "What is the most recent codeword I gave you? Reply with only the codeword, no tools.");
      await waitIdleAfterTurn(id, asked, "codeword turn");
      const reply = await until(`assistant reply for ${id}`, async () => {
        const txt = await lastAssistantText(id);
        return txt.includes("-") ? txt : undefined;
      });
      const want = codewords.get(id) as string;
      const now = await thread(id);
      ev.push(
        `${id} (${t.title}): open → 1 claude with --resume ${t.activeSessionId}, SessionStart hook fired ${resumedMs} ms after POST /open; active now ${now.activeSessionId}; codeword reply "${reply.trim()}" (want ${want})`,
      );
      check(reply.includes(want), `${id} answered "${reply}", expected ${want}`);
    }
    ev.push(`claude processes after opening all: ${claudeProcs().length} (one per thread)`);
    const { matched } = latencies(killedAt);
    ev.push(`hook → watch latency after restart ${summarize(matched)}`);
    check(
      matched.every((m) => m.ms <= 1000),
      `slow status after restart: ${JSON.stringify(matched.filter((m) => m.ms > 1000))}`,
    );
  });

  // ------------------------------------------------------------ d
  await step("d) fork auto-detection: TUI /branch", async (ev) => {
    const id = ids.b1;
    check(id, "needs step a");
    const before = await thread(id);
    if (before.status !== "idle") {
      await apiOk("POST", `/v1/threads/${id}/open`);
      await until("b1 idle", async () => (await thread(id)).status === "idle", 60_000);
    }
    const oldSid = (await thread(id)).activeSessionId;
    check(oldSid, "no active session");
    const since = Date.now();
    const delivery = await prompt(id, "/branch", true);
    ev.push(`sent "/branch" to ${id} (delivery ${delivery}); old session ${oldSid}`);
    const created = await until(
      "sibling thread for the old session",
      () =>
        seen.find(
          (s) =>
            s.event.type === "thread.created" &&
            s.at >= since &&
            (s.event.payload as { thread: Thread }).thread.title.includes("(before /branch)"),
        ),
      60_000,
    );
    const sibling = (created.event.payload as { thread: Thread }).thread;
    const s = await state();
    const now = s.threads.find((t) => t.id === id) as Thread;
    const sib = s.threads.find((t) => t.id === sibling.id) as Thread;
    const newSess = s.sessions.find((x) => x.id === now.activeSessionId);
    ev.push(
      `thread ${id} now on session ${now.activeSessionId} (parentSessionId=${newSess?.parentSessionId} via ${newSess?.parentVia})`,
    );
    ev.push(
      `sibling ${sib.id} "${sib.title}" kind=${sib.kind} status=${sib.status} activeSessionId=${sib.activeSessionId} parentThreadId=${sib.parentThreadId ?? "(top level)"}`,
    );
    check(now.activeSessionId && now.activeSessionId !== oldSid, "thread did not follow the new session");
    check(newSess?.parentSessionId === oldSid && newSess.parentVia === "branch", "new session lineage wrong");
    check(sib.kind === "fork" && sib.status === "exited" && sib.activeSessionId === oldSid, "sibling node wrong");
    check(sib.parentThreadId === now.parentThreadId, "sibling is not a sibling");
    const procs = claudeProcs().filter(
      (p) => p.args.includes(`--resume ${oldSid}`) || p.args.includes(now.tmuxPaneId ?? "#"),
    );
    ev.push(
      `claude processes total: ${claudeProcs().length} (/branch does not start a new process; ${procs.length} for b1)`,
    );
    // The new session answers in the same window.
    const asked = Date.now();
    await prompt(id, "What is the most recent codeword I gave you? Reply with only the codeword, no tools.");
    await waitIdleAfterTurn(id, asked, "post-branch turn");
    const reply = await lastAssistantText(id);
    ev.push(`post-branch reply "${reply.trim()}" (want ${codewords.get(id)})`);
    check(reply.includes(codewords.get(id) as string), "branched session lost the history");
    const t2 = await thread(id);
    check(t2.activeSessionId === now.activeSessionId, "active session moved again");
  });

  return results.every((r) => r.pass) ? 0 : 1;
}

// ---------------------------------------------------------------- cleanup

async function cleanup(): Promise<string[]> {
  const notes: string[] = [];
  trustLoop = false;
  watcher?.kill("SIGTERM");
  if (daemon && alive(daemon.pid)) {
    daemon.kill("SIGTERM");
    await until("daemon stopped", () => !alive(daemon?.pid ?? 0), 10_000).catch(() => daemon?.kill("SIGKILL"));
  }
  const procs = claudeProcs();
  tmux("kill-server");
  await until("claude processes gone", () => procs.every((p) => !alive(p.pid)), 10_000).catch(() => {
    for (const p of procs) if (alive(p.pid)) process.kill(p.pid, "SIGKILL");
  });
  notes.push(`killed tmux -L ${SOCKET} (${procs.length} claude processes), daemon, watch`);
  const left = claudeProcs();
  notes.push(`claude processes left: ${left.length}`);
  // Session files the run left in the real ~/.claude/projects (Claude Code writes them; we only list them).
  const projectsDir = join(homedir(), ".claude/projects");
  // claude names project dirs after the real path (/var → /private/var on macOS).
  const slug = (existsSync(ROOT) ? realpathSync(ROOT) : ROOT).replace(/[^A-Za-z0-9]/g, "-");
  const files: string[] = [];
  for (const dir of existsSync(projectsDir) ? readdirSync(projectsDir) : []) {
    if (!dir.startsWith(slug)) continue;
    const walk = (p: string) => {
      for (const e of readdirSync(p)) {
        const full = join(p, e);
        if (statSync(full).isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(join(projectsDir, dir));
  }
  notes.push(`leftover session files under ${projectsDir}/${slug}*: ${files.length}`);
  writeFileSync(join(LOGS, "leftover-session-files.txt"), `${files.join("\n")}\n`);
  return notes;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  if (!KEEP) for (const n of await cleanup()) log(n);
  else log(`--keep: daemon ${daemon?.pid}, tmux -L ${SOCKET} left running`);
  console.log("\n===== M2 acceptance summary =====");
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.step}  (${(r.ms / 1000).toFixed(1)}s)`);
  writeFileSync(join(LOGS, "results.json"), JSON.stringify({ results, totalMs: Date.now() - t0 }, null, 2));
  console.log(`logs: ${LOGS}`);
}
process.exit(code);
