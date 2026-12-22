#!/usr/bin/env bun
/**
 * iOS pairing end to end against a REAL sandbox daemon (QA round §Q1, §Q3):
 *
 *   IOS_E2E_ROOT=/path/to/scratch bun apps/ios/e2e/run-pairing-e2e.ts
 *
 * - temp CCX_HOME + scratch repo under $IOS_E2E_ROOT/pairing (wiped only if it carries this script's marker)
 * - private tmux server `-L ccx-ios-pair`, daemon on 127.0.0.1:$IOS_PAIR_PORT (default 47891), CCX_TAILSCALE=off and
 *   CCX_PAIRING_ALLOW_LOOPBACK=1 so the simulator on this Mac may claim (it is still marked local and needs approval)
 * - never the user's daemon (47800) or the launchd service; nothing installed globally
 *
 * Plays the Mac: opens the pairing window (POST /v1/pairing with this daemon's own token), approves the claim from
 * the loopback API, attaches a primary terminal at 120×36 that prints a marker (the phone must watch at that size),
 * waits until the phone takes size control, has scrolled and tapped without pasting tmux's buffer, then revokes the device (its sockets close with 4401). The UI side is
 * CcxUITests/LivePairingE2ETests. Screenshots land in $IOS_E2E_ROOT/pairing/shots. Everything started here stops at
 * the end; the simulator is left as it was.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Subprocess, spawn, spawnSync } from "bun";

const REPO = resolve(import.meta.dir, "../../..");
const IOS = join(REPO, "apps/ios");
const CLI = join(REPO, "apps/daemon/src/cli/main.ts");
const ROOT = resolve(join(process.env.IOS_E2E_ROOT ?? join(tmpdir(), "ccx-ios-e2e"), "pairing"));
const MARKER = ".ccx-ios-pairing-e2e";
const SOCKET = "ccx-ios-pair";
const PORT = Number(process.env.IOS_PAIR_PORT ?? 47891);
const SIMULATOR = process.env.IOS_E2E_SIMULATOR_ID ?? "";
const DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer";
const DERIVED_DATA = resolve(process.env.IOS_E2E_DERIVED_DATA ?? join(ROOT, "DerivedData"));
const CCX_HOME = join(ROOT, "ccx-home");
const LOGS = join(ROOT, "logs");
const SHOTS = join(ROOT, "shots");
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT = "pair-e2e";
const MARKER_TEXT = "MAC-SIDE-MARKER";
const PASTE_TEXT = "MIDDLE-CLICK-PASTE";

if (PORT === 47800) throw new Error("refusing the default port 47800 (the user's daemon)");

const t0 = Date.now();
const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);
const sleep = (ms: number) => Bun.sleep(ms);
function sh(cmd: string[], allowFail = false): string {
  const r = spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0 && !allowFail) throw new Error(`${cmd.join(" ")} → ${r.exitCode}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await sleep(250);
  }
}

let token = "";
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// ---------------------------------------------------------------- setup

if (existsSync(ROOT) && readdirSync(ROOT).length > 0 && !existsSync(join(ROOT, MARKER))) {
  throw new Error(`refusing to wipe ${ROOT}: not created by this script`);
}
sh(["tmux", "-L", SOCKET, "kill-server"], true);
rmSync(ROOT, { recursive: true, force: true });
for (const d of [ROOT, LOGS, SHOTS]) mkdirSync(d, { recursive: true });
writeFileSync(join(ROOT, MARKER), "");
const repo = join(ROOT, PROJECT);
mkdirSync(repo);
sh(["git", "-C", repo, "init", "-q", "-b", "main"]);
sh(["git", "-C", repo, "config", "user.email", "pair-e2e@example.invalid"]);
sh(["git", "-C", repo, "config", "user.name", "pair e2e"]);
writeFileSync(join(repo, "README.md"), "# pair-e2e\n");
sh(["git", "-C", repo, "add", "README.md"]);
sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined || k === "TMUX" || k === "TMUX_PANE" || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("CCX_")) continue;
  env[k] = v;
}
let daemon: Subprocess | undefined;
let xcode: Subprocess | undefined;
let mac: WebSocket | undefined;
let exitCode = 1;

async function cleanup(): Promise<void> {
  try { mac?.close(); } catch {}
  if (xcode && xcode.exitCode === null) xcode.kill();
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await Promise.race([daemon.exited, sleep(5000)]);
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
  sh(["tmux", "-L", SOCKET, "kill-server"], true);
  log("stopped daemon and private tmux server");
}
process.on("SIGINT", async () => { await cleanup(); process.exit(130); });

try {
  daemon = spawn(["bun", CLI, "daemon"], {
    cwd: ROOT,
    env: {
      ...env,
      CCX_HOME,
      CCX_PORT: String(PORT),
      CCX_TAILSCALE: "off",
      CCX_TMUX_SOCKET: SOCKET,
      CCX_PAIRING_ALLOW_LOOPBACK: "1",
      CCX_WORKTREE_ROOT: join(ROOT, "wt"),
      CCX_CLAUDE_BIN: "/usr/bin/false",
    },
    stdout: Bun.file(join(LOGS, "daemon.log")),
    stderr: Bun.file(join(LOGS, "daemon.err.log")),
  });
  await until("daemon", async () => {
    if (!token && existsSync(join(CCX_HOME, "token"))) token = readFileSync(join(CCX_HOME, "token"), "utf8").trim();
    return token ? (await fetch(`${BASE}/v1/state`, { headers: { authorization: `Bearer ${token}` } })).status === 200 : false;
  }, 30_000);
  log(`daemon up on ${BASE}`);

  const { project } = await api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: repo });
  const { thread } = await api<{ thread: { id: string; title: string } }>("POST", "/v1/threads", {
    projectId: project.id, kind: "terminal",
  });
  // A user title stays put (job titles change with every command the "Mac" runs).
  await api("PATCH", `/v1/threads/${thread.id}`, { title: "Mac terminal" });
  log(`terminal thread ${thread.id}`);

  // The Mac's terminal: a primary client at 120×36 that prints a marker and some colour.
  mac = new WebSocket(`ws://127.0.0.1:${PORT}/v1/threads/${thread.id}/pty?cols=120&rows=36&role=primary`, {
    headers: { authorization: `Bearer ${token}` },
  } as unknown as string[]);
  mac.binaryType = "arraybuffer";
  await until("mac terminal ready", () => new Promise((ok) => {
    mac!.onmessage = (e) => { if (typeof e.data === "string" && e.data.includes('"ready"')) ok(true); };
    setTimeout(() => ok(false), 1000);
  }), 20_000);
  const type = (s: string) => mac!.send(new TextEncoder().encode(s));
  // The shell may still be reading its rc files (typeahead can be dropped): type until the marker is on the pane.
  const pane = () => sh(["tmux", "-L", SOCKET, "capture-pane", "-p", "-t", thread.id], true);
  await until("marker on the Mac's pane", async () => {
    await sleep(1500);
    if (pane().includes(MARKER_TEXT)) return true;
    type("clear; printf '\\033[1;35m%s\\033[0m  the Mac sets this terminal to 120x36\\n' " + MARKER_TEXT + "\r");
    await sleep(500);
    return pane().includes(MARKER_TEXT);
  }, 30_000);
  type("for i in $(seq 1 8); do printf '\\033[3%dm%-118s|\\033[0m\\n' $((i%7+1)) \"row $i: a long line that fills the Mac's 120 columns so the phone has to fit or pan\"; done\r");
  type("git --no-pager log --oneline --decorate; ls -la\r");
  // What a middle click would paste.
  sh(["tmux", "-L", SOCKET, "set-buffer", PASTE_TEXT]);
  await sleep(1000);
  log(`Mac pane:\n${pane().trimEnd()}`);

  // Open the pairing window like the Mac app's "Pair iPhone".
  const offer = await api<{ code: string; qr: string; reachability: { ok: boolean; problems: { code: string }[] } }>("POST", "/v1/pairing");
  log(`pairing code ${offer.code} (reachability ok: ${offer.reachability.ok}; ${offer.reachability.problems.map((p) => p.code).join(",")})`);
  writeFileSync(join(LOGS, "qr.txt"), offer.qr);

  // Approve the first claim after a few seconds (time for the "waiting" screenshot), as the person at the Mac would.
  const approver = (async () => {
    const claim = await until("a claim from the phone", async () => {
      const r = await api<{ claims: { id: string; deviceName: string; peer: { local: boolean } }[] }>("GET", "/v1/pairing/pending");
      return r.claims[0];
    }, 180_000);
    log(`claim ${claim.id} from "${claim.deviceName}" (local: ${claim.peer.local}); approving in 4 s`);
    await sleep(4000);
    const decision = await api<{ device: { id: string; name: string } }>("POST", `/v1/pairing/${claim.id}/approve`);
    log(`approved: device ${decision.device.id}`);
    const device = decision.device.id;

    // The terminal opens at the phone's size; the test gives it back to the Mac, takes it again, then the device is revoked.
    const controlledBy = (phone: boolean) => async () => {
      const sc = await api<{ controller?: { deviceId?: string } }>("GET", `/v1/threads/${thread.id}/size-control`);
      return sc.controller && (sc.controller.deviceId === device) === phone ? sc.controller : undefined;
    };
    await until("phone sets the size on opening", controlledBy(true), 240_000);
    await until("Mac has its size back", controlledBy(false), 60_000);
    await until("phone takes size control", controlledBy(true), 120_000);
    const sc = await api<{ controller?: { cols: number; rows: number } }>("GET", `/v1/threads/${thread.id}/size-control`);
    log(`phone controls the size now (${sc.controller?.cols}×${sc.controller?.rows})`);
    await until("the phone is done in the terminal", async () => /^phone-is-done$/m.test(pane()), 120_000);
    if (pane().includes(PASTE_TEXT)) throw new Error("a tap or drag on the phone pasted tmux's buffer");
    log("scrolled and tapped, nothing pasted; revoking in 4 s");
    await sleep(4000);
    await api("DELETE", `/v1/devices/${device}`);
    log("device revoked");
  })();

  const args = [
    "xcodebuild", "-project", join(IOS, "Ccx.xcodeproj"), "-scheme", "Ccx",
    "-destination", SIMULATOR ? `id=${SIMULATOR}` : "platform=iOS Simulator,name=iPhone 17 Pro",
    "-derivedDataPath", DERIVED_DATA, "-only-testing:CcxUITests/LivePairingE2ETests", "test",
  ];
  xcode = spawn(args, {
    env: {
      ...process.env,
      DEVELOPER_DIR,
      TEST_RUNNER_CCX_PAIR_CODE: offer.code,
      TEST_RUNNER_CCX_PAIR_ADDRESS: `127.0.0.1:${PORT}`,
      TEST_RUNNER_CCX_PAIR_PROJECT: PROJECT,
      TEST_RUNNER_CCX_PAIR_THREAD: "Mac terminal",
      TEST_RUNNER_CCX_E2E_SHOTS: SHOTS,
    },
    stdout: Bun.file(join(LOGS, "xcodebuild.log")),
    stderr: Bun.file(join(LOGS, "xcodebuild.err.log")),
  });
  const code = await xcode.exited;
  await Promise.race([approver, sleep(1000)]).catch((e) => log(`approver: ${e}`));
  log(`xcodebuild exited ${code}`);

  // Daemon side: the device is gone and its token no longer works.
  const devices = await api<{ devices: unknown[] }>("GET", "/v1/devices");
  log(`devices after revoke: ${devices.devices.length}`);
  const ran = /Executed [1-9]\d* tests?, with 0 failures/.test(readFileSync(join(LOGS, "xcodebuild.log"), "utf8"));
  if (!ran) log("the UI test did not run (or failed): see logs/xcodebuild.log");
  exitCode = code === 0 && ran && devices.devices.length === 0 ? 0 : 1;
  log(exitCode === 0 ? "PASS" : "FAIL");
} catch (e) {
  log(`error: ${e instanceof Error ? e.message : e}`);
} finally {
  await cleanup();
}
process.exit(exitCode);
