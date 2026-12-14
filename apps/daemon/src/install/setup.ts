/**
 * Zero-command install: `ccx setup` (what the macOS app runs silently on first launch and after an update) and
 * `ccx setup --uninstall`. Idempotent: running it again changes nothing unless something is missing or stale.
 *
 *   1. `$CCX_HOME/bin/ccx`: a copy of the self-contained binary that runs this (atomic replace; a running daemon
 *      keeps its old inode), or, from source, a tiny `exec bun main.ts` wrapper.
 *   2. `$CCX_HOME/hooks/`: the hook scripts (embedded in the binary). The daemon writes launch-settings.json and
 *      mcp.json itself on start, pointing at these and at `$CCX_HOME/bin/ccx mcp`.
 *   3. A `ccx` symlink on PATH (~/.local/bin, else /usr/local/bin, else /opt/homebrew/bin; first writable one). An
 *      existing `ccx` that is not ours is never replaced.
 *   4. `~/Library/LaunchAgents/dev.ccx.daemon.plist` running `$CCX_HOME/bin/ccx daemon` (KeepAlive,
 *      AbandonProcessGroup so tmux and claude survive daemon restarts), then load / restart it only as needed:
 *      bootstrap when not loaded, bootout + bootstrap when the plist changed, `kickstart -k` when the binary
 *      changed or the running daemon reports another version/build. Then waits for GET /v1/health.
 *   5. Only with `globalHooks`: ccx's hooks in Claude Code's user settings (sessions started outside ccx show up
 *      and can be taken over by hook pid). Off by default: ccx-launched claude and terminal tabs get the hooks
 *      through `--settings`, and nothing outside $CCX_HOME is edited silently.
 *
 * Uninstall removes 1-4 (and 5 when present), never the data ($CCX_HOME/ccx.db, token, logs, exports) and never
 * tmux or running claude sessions.
 */
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ensureHookScripts, isCompiledBinary } from "@ccx/hooks";
import type { HealthResponse } from "@ccx/protocol";
import { isShimFile } from "../threads/terminal";
import { type ExecLike, LAUNCHD_LABEL } from "./doctor";
import {
  type CcxInstallOptions,
  claudeConfigDir,
  hookScriptsDir,
  type InstallResult,
  SettingsInstaller,
} from "./installer";

/** What runs the daemon: the self-contained binary, or bun + the CLI entry (from source). */
export type DaemonSource = { kind: "binary"; path: string } | { kind: "source"; bun: string; entry: string };

export interface SetupOptions {
  /** The user's home (plist location, ~/.local/bin). */
  home: string;
  ccxHome: string;
  port: number;
  uid: number;
  platform: NodeJS.Platform;
  source: DaemonSource;
  /** Version/build the running daemon must report after setup (this binary's own). */
  expect: { version: string; build: string };
  /** Directory for the `ccx` symlink; default: first writable of ~/.local/bin, /usr/local/bin, /opt/homebrew/bin. */
  binDir?: string;
  /** Load/restart the LaunchAgent and wait for the daemon (default true). */
  start?: boolean;
  /** Also install ccx's hooks into Claude Code's user settings (default false). */
  globalHooks?: boolean;
  /** PATH of the setup process; used to put claude/tmux/git on the daemon's PATH. */
  path?: string;
  /**
   * Bundle id of the app that ships this daemon (the macOS app, `dev.ccx.mac`): written as the LaunchAgent's
   * AssociatedBundleIdentifiers so macOS attributes the agent (Login Items, and TCC privacy prompts such as
   * "… would like to access files in your Desktop folder") to the app. Default: the enclosing `.app` of the
   * running binary, if any (see appBundleIdOf). docs/api-changes-2026-12.md "Folder access".
   */
  appBundleId?: string;
}

export interface SetupDeps {
  exec: ExecLike;
  /** GET /v1/health with the token; undefined when not reachable. */
  health?: (url: string, token: string | undefined) => Promise<HealthResponse | undefined>;
  /** Max wait for a healthy daemon after (re)starting it. Default 15 s. */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Global hooks installer (tests inject one that writes into a temp dir). */
  installer?: Pick<SettingsInstaller, "install" | "uninstall">;
  log?: (line: string) => void;
}

export type StepStatus = "created" | "updated" | "unchanged" | "removed" | "skipped" | "conflict" | "failed";

export interface SetupReport {
  ok: boolean;
  version: string;
  build: string;
  executable: { path: string; status: StepStatus };
  hooksDir: string;
  cli: { path?: string; target: string; status: StepStatus; onPath: boolean; note?: string };
  launchAgent: { path: string; status: StepStatus; action: "bootstrap" | "reload" | "kickstart" | "none" | "skipped" };
  daemon?: { url: string; healthy: boolean; version?: string; build?: string; pid?: number };
  globalHooks?: { status: StepStatus; changes: number };
  notes: string[];
}

export const LAUNCH_AGENT_LABEL = LAUNCHD_LABEL;
/** launchd starts agents with a minimal PATH; claude, tmux and git usually live in one of these. */
export const BASE_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function launchAgentPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

export function installedExecutable(ccxHome: string): string {
  return join(ccxHome, "bin", "ccx");
}

/** How this process was started: compiled binary or `bun <entry>`. */
export function currentSource(): DaemonSource {
  if (isCompiledBinary()) return { kind: "binary", path: process.execPath };
  return { kind: "source", bun: process.execPath, entry: resolve(import.meta.dir, "..", "cli", "main.ts") };
}

function xml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Directories for the daemon's PATH: where claude/tmux/git are found now, plus the usual install dirs. A ccx
 * claude shim (setup run from a ccx terminal tab, whose PATH starts with `$CCX_HOME/shim`) is never one of them.
 */
export function daemonPath(home: string, path: string | undefined): string {
  const known = [join(home, ".local", "bin"), join(home, ".claude", "local"), join(home, ".bun", "bin")];
  const fromEnv = (path ?? "").split(":").filter((d) => isAbsolute(d) && !isShimFile(join(d, "claude")));
  const dirs: string[] = [];
  for (const tool of ["claude", "tmux", "git"]) {
    for (const d of [...fromEnv, ...known, ...BASE_PATH]) {
      if (existsSync(join(d, tool))) {
        dirs.push(d);
        break;
      }
    }
  }
  return [...new Set([...dirs, ...known.filter((d) => existsSync(d)), ...BASE_PATH])].join(":");
}

/** Reverse-DNS bundle identifier (what CFBundleIdentifier may contain). */
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function isBundleId(id: string): boolean {
  return BUNDLE_ID_RE.test(id);
}

/**
 * CFBundleIdentifier of the `.app` that contains `executable` (e.g. `/Applications/ccx.app/Contents/Resources/
 * daemon/ccxd` → `dev.ccx.mac`), else undefined. Reads Contents/Info.plist with plutil (any plist format), falling
 * back to the XML text.
 */
export function appBundleIdOf(executable: string): string | undefined {
  const m = /^(.*?\.app)\/Contents\//.exec(executable);
  if (!m) return undefined;
  const info = join(m[1] as string, "Contents", "Info.plist");
  if (!existsSync(info)) return undefined;
  let id: string | undefined;
  try {
    const r = Bun.spawnSync(["/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", info], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (r.exitCode === 0) id = r.stdout.toString().trim();
  } catch {
    id = undefined;
  }
  if (!id) id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(readText(info) ?? "")?.[1]?.trim();
  return id && isBundleId(id) ? id : undefined;
}

export function renderLaunchAgent(o: {
  executable: string;
  home: string;
  ccxHome: string;
  path: string;
  port?: number;
  /** AssociatedBundleIdentifiers: the app this agent belongs to (TCC prompts and Login Items name the app). */
  associatedBundleIds?: string[];
}): string {
  const assoc = (o.associatedBundleIds ?? []).filter(isBundleId);
  const env: [string, string][] = [
    ["PATH", o.path],
    ["HOME", o.home],
    ["CCX_HOME", o.ccxHome],
    ...(o.port !== undefined ? ([["CCX_PORT", String(o.port)]] as [string, string][]) : []),
  ];
  const logs = join(o.ccxHome, "logs");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.executable)}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(o.ccxHome)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(join(logs, "daemon.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logs, "daemon.err.log"))}</string>
${
  assoc.length
    ? `  <key>AssociatedBundleIdentifiers</key>\n  <array>\n${assoc.map((id) => `    <string>${xml(id)}</string>`).join("\n")}\n  </array>\n`
    : ""
}  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n")}
  </dict>
</dict>
</plist>
`;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, content: string | Uint8Array, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function sha256(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

/** Step 1. */
export function installExecutable(ccxHome: string, source: DaemonSource): { path: string; status: StepStatus } {
  const target = installedExecutable(ccxHome);
  mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
  const existed = existsSync(target);
  if (source.kind === "binary") {
    if (resolve(source.path) === resolve(target)) return { path: target, status: "unchanged" };
    if (existed && sha256(target) === sha256(source.path)) return { path: target, status: "unchanged" };
    const tmp = `${target}.tmp-${process.pid}`;
    copyFileSync(source.path, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, target);
    return { path: target, status: existed ? "updated" : "created" };
  }
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const script = `#!/bin/sh\n# ccx (from source; generated by \`ccx setup\`)\nexec ${q(source.bun)} ${q(source.entry)} "$@"\n`;
  if (readText(target) === script) return { path: target, status: "unchanged" };
  writeAtomic(target, script, 0o755);
  return { path: target, status: existed ? "updated" : "created" };
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A `ccx` link we may replace: one pointing at a ccx install (ours or an older one), never anything else. */
function isOurs(link: string, target: string): boolean {
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    const to = resolve(dirname(link), readlinkSync(link));
    return to === target || /\/\.ccx\/bin\/ccx$/.test(to) || /apps\/daemon\/src\/cli\/main\.ts$/.test(to);
  } catch {
    return false;
  }
}

export function cliCandidates(home: string): string[] {
  return [join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
}

/** Step 3. */
export function installCliLink(
  home: string,
  target: string,
  opts: { binDir?: string; path?: string } = {},
): SetupReport["cli"] {
  const pathDirs = new Set((opts.path ?? "").split(":"));
  const candidates = opts.binDir ? [opts.binDir] : cliCandidates(home);
  const notes: string[] = [];
  for (const dir of candidates) {
    if (dir === join(home, ".local", "bin") && !existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
    if (!existsSync(dir) || !writable(dir)) continue;
    const link = join(dir, "ccx");
    const onPath = pathDirs.has(dir);
    let exists = false;
    try {
      lstatSync(link);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists && !isOurs(link, target)) {
      notes.push(`${link} exists and is not ccx's`);
      continue;
    }
    if (exists && resolve(dir, readlinkSync(link)) === target)
      return { path: link, target, status: "unchanged", onPath };
    if (exists) unlinkSync(link);
    symlinkSync(target, link);
    return { path: link, target, status: exists ? "updated" : "created", onPath };
  }
  return {
    target,
    status: "conflict",
    onPath: false,
    note: notes.join("; ") || "no writable directory for the ccx command",
  };
}

function removeCliLinks(home: string, target: string, binDir?: string): StepStatus {
  let removed = false;
  for (const dir of binDir ? [binDir] : cliCandidates(home)) {
    const link = join(dir, "ccx");
    if (isOurs(link, target)) {
      unlinkSync(link);
      removed = true;
    }
  }
  return removed ? "removed" : "unchanged";
}

const tokenOf = (ccxHome: string) => readText(join(ccxHome, "token"))?.trim() || undefined;

export const defaultHealth = async (url: string, token: string | undefined): Promise<HealthResponse | undefined> => {
  try {
    const res = await fetch(`${url}/v1/health`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as HealthResponse;
  } catch {
    return undefined;
  }
};

function globalHooksOptions(o: SetupOptions): CcxInstallOptions {
  const dir = hookScriptsDir(o.ccxHome);
  const claudeDir = claudeConfigDir(o.home, process.env);
  return {
    home: o.home,
    ccxHome: o.ccxHome,
    settingsPath: join(claudeDir, "settings.json"),
    claudeMdPath: join(claudeDir, "CLAUDE.md"),
    hookBin: join(dir, "ccx-hook"),
    statuslineBin: join(dir, "ccx-statusline"),
    // The daemon owns $CCX_HOME/mcp.json (written on start for the binary it runs).
    mcp: false,
  };
}

async function launchctl(deps: SetupDeps, args: string[]): Promise<{ code: number; out: string }> {
  try {
    const r = await deps.exec(["launchctl", ...args], { timeoutMs: 10_000 });
    return { code: r.code, out: `${r.stdout}${r.stderr}` };
  } catch (err) {
    return { code: -1, out: err instanceof Error ? err.message : String(err) };
  }
}

export async function runSetup(o: SetupOptions, deps: SetupDeps): Promise<SetupReport> {
  const notes: string[] = [];
  const url = `http://127.0.0.1:${o.port}`;
  const health = deps.health ?? defaultHealth;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  mkdirSync(o.ccxHome, { recursive: true, mode: 0o700 });
  mkdirSync(join(o.ccxHome, "logs"), { recursive: true, mode: 0o700 });

  const executable = installExecutable(o.ccxHome, o.source);
  const hooksDir = ensureHookScripts(hookScriptsDir(o.ccxHome));
  const cli = installCliLink(o.home, executable.path, {
    ...(o.binDir ? { binDir: o.binDir } : {}),
    ...(o.path ? { path: o.path } : {}),
  });
  if (cli.status === "conflict") notes.push(`ccx command not linked: ${cli.note}`);
  else if (!cli.onPath) notes.push(`${dirname(cli.path ?? "")} is not on PATH; add it to use \`ccx\` in a terminal`);

  const bundleId =
    o.appBundleId !== undefined ? o.appBundleId : o.source.kind === "binary" ? appBundleIdOf(o.source.path) : undefined;
  if (bundleId !== undefined && !isBundleId(bundleId)) notes.push(`ignored invalid app bundle id "${bundleId}"`);
  const plistPath = launchAgentPath(o.home);
  const plist = renderLaunchAgent({
    executable: executable.path,
    home: o.home,
    ccxHome: o.ccxHome,
    path: daemonPath(o.home, o.path),
    ...(o.port !== 47800 ? { port: o.port } : {}),
    ...(bundleId ? { associatedBundleIds: [bundleId] } : {}),
  });
  const before = readText(plistPath);
  let plistStatus: StepStatus = "unchanged";
  if (before !== plist) {
    writeAtomic(plistPath, plist, 0o644);
    plistStatus = before === undefined ? "created" : "updated";
  }

  const report: SetupReport = {
    ok: cli.status !== "failed",
    version: o.expect.version,
    build: o.expect.build,
    executable,
    hooksDir,
    cli,
    launchAgent: { path: plistPath, status: plistStatus, action: "skipped" },
    notes,
  };

  if (o.globalHooks) {
    const installer = deps.installer ?? new SettingsInstaller();
    try {
      const res: InstallResult = await installer.install({ ...globalHooksOptions(o), dryRun: false });
      const changes = res.changes.filter((c) => c.action !== "unchanged").length;
      report.globalHooks = { status: changes > 0 ? "updated" : "unchanged", changes };
    } catch (err) {
      report.globalHooks = { status: "failed", changes: 0 };
      notes.push(`global hooks not installed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (o.start === false || o.platform !== "darwin") {
    if (o.platform !== "darwin") notes.push("launchd is macOS only: start the daemon with `ccx daemon`");
    return report;
  }

  const domain = `gui/${o.uid}`;
  const service = `${domain}/${LAUNCH_AGENT_LABEL}`;
  const loaded = (await launchctl(deps, ["print", service])).code === 0;
  const running = await health(url, tokenOf(o.ccxHome));
  const stale =
    running !== undefined && (running.version !== o.expect.version || (running.build ?? "dev") !== o.expect.build);
  let action: SetupReport["launchAgent"]["action"] = "none";
  if (!loaded) {
    if (running) {
      // Something else (e.g. `ccx daemon` in a terminal) serves the port: launchd's copy could not bind.
      notes.push(
        `a daemon not started by launchd is serving ${url} (pid ${running.pid}); stop it, then run setup again`,
      );
      report.ok = false;
      report.daemon = {
        url,
        healthy: true,
        version: running.version,
        ...(running.build ? { build: running.build } : {}),
        pid: running.pid,
      };
      report.launchAgent.action = "none";
      return report;
    }
    action = "bootstrap";
  } else if (plistStatus !== "unchanged") action = "reload";
  else if (executable.status !== "unchanged" || stale || !running) action = "kickstart";

  if (action === "reload") await launchctl(deps, ["bootout", service]);
  if (action === "bootstrap" || action === "reload") {
    const r = await launchctl(deps, ["bootstrap", domain, plistPath]);
    if (r.code !== 0) {
      notes.push(`launchctl bootstrap failed (${r.code}): ${r.out.trim()}`);
      report.ok = false;
    }
  } else if (action === "kickstart") {
    const r = await launchctl(deps, ["kickstart", "-k", service]);
    if (r.code !== 0) {
      notes.push(`launchctl kickstart failed (${r.code}): ${r.out.trim()}`);
      report.ok = false;
    }
  }
  report.launchAgent.action = action;

  // Wait for the expected daemon.
  const deadline = Date.now() + (deps.waitMs ?? 15_000);
  let h: HealthResponse | undefined;
  for (;;) {
    h = await health(url, tokenOf(o.ccxHome));
    const good = h && h.version === o.expect.version && (h.build ?? "dev") === o.expect.build;
    if (good || Date.now() >= deadline) break;
    await sleep(250);
  }
  const healthy = h !== undefined && h.version === o.expect.version && (h.build ?? "dev") === o.expect.build;
  report.daemon = {
    url,
    healthy,
    ...(h ? { version: h.version, pid: h.pid, ...(h.build ? { build: h.build } : {}) } : {}),
  };
  if (!healthy) {
    report.ok = false;
    notes.push(
      h
        ? `the daemon answers but reports ${h.version}/${h.build ?? "dev"}, expected ${o.expect.version}/${o.expect.build}`
        : `the daemon did not answer on ${url}; see ${join(o.ccxHome, "logs", "daemon.err.log")}`,
    );
  }
  return report;
}

export interface UninstallReport {
  ok: boolean;
  launchAgent: StepStatus;
  executable: StepStatus;
  cli: StepStatus;
  hooksDir: StepStatus;
  globalHooks: StepStatus;
  notes: string[];
}

export async function runUninstall(
  o: Pick<SetupOptions, "home" | "ccxHome" | "uid" | "platform" | "binDir">,
  deps: Pick<SetupDeps, "exec" | "installer">,
): Promise<UninstallReport> {
  const notes: string[] = [];
  const plistPath = launchAgentPath(o.home);
  let launchAgent: StepStatus = "unchanged";
  if (o.platform === "darwin") {
    const service = `gui/${o.uid}/${LAUNCH_AGENT_LABEL}`;
    if ((await launchctl(deps, ["print", service])).code === 0) await launchctl(deps, ["bootout", service]);
  }
  if (existsSync(plistPath)) {
    rmSync(plistPath);
    launchAgent = "removed";
  }
  const exe = installedExecutable(o.ccxHome);
  const cli = removeCliLinks(o.home, exe, o.binDir);
  let executable: StepStatus = "unchanged";
  if (existsSync(exe)) {
    rmSync(exe);
    executable = "removed";
  }
  let globalHooks: StepStatus = "unchanged";
  try {
    const installer = deps.installer ?? new SettingsInstaller();
    const res = await installer.uninstall({
      ...globalHooksOptions({
        ...o,
        port: 0,
        source: { kind: "source", bun: "", entry: "" },
        expect: { version: "", build: "" },
      }),
      dryRun: false,
    });
    if (res.changes.some((c) => c.action === "remove")) globalHooks = "removed";
  } catch (err) {
    globalHooks = "failed";
    notes.push(`global hooks not removed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // After the global hooks: their commands point into this directory.
  let hooksDir: StepStatus = "unchanged";
  for (const dir of [hookScriptsDir(o.ccxHome), join(o.ccxHome, "shim"), join(o.ccxHome, "shell")]) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      hooksDir = "removed";
    }
  }
  notes.push(`kept ${o.ccxHome} data (ccx.db, token, logs); tmux and running claude sessions are untouched`);
  return { ok: globalHooks !== "failed", launchAgent, executable, cli, hooksDir, globalHooks, notes };
}
