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
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ensureHookScripts, HOOK_SCRIPTS, isCompiledBinary } from "@ccx/hooks";
import type { HealthResponse, Prerequisites } from "@ccx/protocol";
import { ensureCcxHome, HOME_MARKER } from "../config";
import { UPLOAD_DIR_RE } from "../files/service";
import { isShimFile } from "../threads/terminal";
import { type ExecLike, LAUNCHD_LABEL } from "./doctor";
import { helperDir, installHelper, removeHelper } from "./helper";
import {
  type CcxInstallOptions,
  claudeConfigDir,
  hookScriptsDir,
  type InstallResult,
  SettingsInstaller,
} from "./installer";
import { readiness } from "./prereqs";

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
  /** launchd label (default dev.ccx.daemon). Isolated instances (previews, tests) use their own. */
  label?: string;
  /** LaunchAgent plist (default ~/Library/LaunchAgents/<label>.plist). */
  plistPath?: string;
  /**
   * Daemon settings from the environment of `ccx setup` (PERSISTED_SETTINGS keys). Written into the LaunchAgent;
   * a key not given keeps the value the installed LaunchAgent already has, an empty value removes it.
   */
  settings?: Readonly<Record<string, string | undefined>>;
  /**
   * Run the daemon through the helper app (install/helper.ts). Default: only the user's own installation (the default
   * label), so that isolated instances never show up under its name in System Settings.
   */
  helper?: boolean;
}

/**
 * Non-secret daemon settings carried into the LaunchAgent, so the managed daemon keeps the user's choices
 * (notably the network exposure: CCX_TAILSCALE=off, the Tailscale login allowlist) across setup and upgrades.
 */
export const PERSISTED_SETTINGS = [
  "CCX_TAILSCALE",
  "CCX_TAILSCALE_LOGINS",
  "CCX_TAILSCALE_BIN",
  "CCX_TMUX_SOCKET",
  "CCX_WORKTREE_ROOT",
  "CCX_BRANCH_PREFIX",
  "CCX_CLAUDE_BIN",
  "CCX_CODEX_BIN",
  "CCX_CLAUDE_PROJECTS_DIR",
] as const;

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;

function checkLabel(label: string): string {
  if (!LABEL_RE.test(label)) throw new Error(`invalid launchd label "${label}"`);
  return label;
}

/** Files and directories `ccx setup` installed: what uninstall may remove (nothing else). */
export interface InstallManifest {
  version: 1;
  label: string;
  plist: string;
  files: string[];
  /** Removed by uninstall only when empty. */
  dirs: string[];
}

export function manifestPath(ccxHome: string): string {
  return join(ccxHome, "install-manifest.json");
}

function readManifest(ccxHome: string): InstallManifest | undefined {
  try {
    const m = JSON.parse(readFileSync(manifestPath(ccxHome), "utf8")) as InstallManifest;
    return m && m.version === 1 && Array.isArray(m.files) && Array.isArray(m.dirs) ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Strings of `<key>K</key><string>V</string>` pairs inside the plist's EnvironmentVariables dict. */
export function plistEnvironment(plist: string): Record<string, string> {
  const unxml = (v: string) =>
    v
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&");
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? "";
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    out[unxml(m[1] as string)] = unxml(m[2] as string);
  }
  return out;
}

/** The plist's AssociatedBundleIdentifiers (valid ids only). */
function plistBundleIds(plist: string): string[] {
  const block = /<key>AssociatedBundleIdentifiers<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] as string).filter(isBundleId);
}

function plistLabel(plist: string): string | undefined {
  return /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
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
  /**
   * tmux / claude / git as the daemon will find them (install/prereqs.ts), reported separately from the service.
   * Called with the PATH the LaunchAgent gets. Absent → not reported.
   */
  prerequisites?: (path: string) => Promise<Prerequisites>;
  log?: (line: string) => void;
}

export type StepStatus = "created" | "updated" | "unchanged" | "removed" | "skipped" | "conflict" | "failed";

export interface SetupReport {
  ok: boolean;
  version: string;
  build: string;
  executable: { path: string; status: StepStatus };
  /** The helper app launchd runs the daemon through (install/helper.ts). */
  helper?: { path: string; status: StepStatus };
  hooksDir: string;
  cli: { path?: string; target: string; status: StepStatus; onPath: boolean; note?: string };
  launchAgent: { path: string; status: StepStatus; action: "bootstrap" | "reload" | "kickstart" | "none" | "skipped" };
  daemon?: { url: string; healthy: boolean; version?: string; build?: string; pid?: number };
  globalHooks?: { status: StepStatus; changes: number };
  /** The tools the daemon needs, as it will find them; `ready.claude` false: show their problems. */
  prerequisites?: Prerequisites;
  /** `service`: the daemon answers (setup ok); `claude`: new Claude threads can start (tmux, claude, signed in). */
  ready?: { service: boolean; claude: boolean };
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
 * Directories for the daemon's PATH: where claude/tmux/git/codex are found now, the usual install dirs, then every other
 * directory of the given PATH (a tool installed there later is found, and node from nvm and the like reaches
 * Claude's hooks and MCP servers). A ccx claude shim (setup run from a ccx terminal tab, whose PATH starts with
 * `$CCX_HOME/shim`) is never one of them.
 */
export function daemonPath(home: string, path: string | undefined): string {
  const known = [join(home, ".local", "bin"), join(home, ".claude", "local"), join(home, ".bun", "bin")];
  const fromEnv = (path ?? "").split(":").filter((d) => isAbsolute(d) && !isShimFile(join(d, "claude")));
  const dirs: string[] = [];
  for (const tool of ["claude", "tmux", "git", "codex"]) {
    for (const d of [...fromEnv, ...known, ...BASE_PATH]) {
      if (existsSync(join(d, tool))) {
        dirs.push(d);
        break;
      }
    }
  }
  return [...new Set([...dirs, ...known.filter((d) => existsSync(d)), ...fromEnv, ...BASE_PATH])].join(":");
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
  /** Runs the daemon through this helper (install/helper.ts). */
  helper?: string;
  home: string;
  ccxHome: string;
  path: string;
  port?: number;
  /** Default LAUNCH_AGENT_LABEL. */
  label?: string;
  /** Extra daemon settings (PERSISTED_SETTINGS). */
  settings?: Readonly<Record<string, string>>;
  /** AssociatedBundleIdentifiers: the app this agent belongs to (TCC prompts and Login Items name the app). */
  associatedBundleIds?: string[];
}): string {
  const assoc = (o.associatedBundleIds ?? []).filter(isBundleId);
  const env: [string, string][] = [
    ["PATH", o.path],
    ["HOME", o.home],
    ["CCX_HOME", o.ccxHome],
    ...(o.port !== undefined ? ([["CCX_PORT", String(o.port)]] as [string, string][]) : []),
    ...Object.entries(o.settings ?? {})
      .filter(([k, v]) => (PERSISTED_SETTINGS as readonly string[]).includes(k) && v !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  ];
  const logs = join(o.ccxHome, "logs");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(o.label ?? LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${(o.helper ? [o.helper, "run"] : []).map((a) => `    <string>${xml(a)}</string>\n`).join("")}    <string>${xml(o.executable)}</string>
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

function writeManifest(ccxHome: string, m: InstallManifest): void {
  const prev = readManifest(ccxHome);
  // Keep files a previous setup installed (e.g. an older `ccx` link location) so uninstall still finds them.
  const files = [...new Set([...(prev?.files ?? []), ...m.files])];
  const dirs = [...new Set([...(prev?.dirs ?? []), ...m.dirs])];
  const next = `${JSON.stringify({ ...m, files, dirs }, null, 2)}\n`;
  if (readText(manifestPath(ccxHome)) !== next) writeAtomic(manifestPath(ccxHome), next, 0o600);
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

/**
 * What `--global-hooks` (and the app's "outside-session integration" setting, install/outside.ts) installs into
 * Claude Code's user settings. `env`: where CLAUDE_CONFIG_DIR is read (default process.env).
 */
export function globalHooksOptions(
  o: Pick<SetupOptions, "home" | "ccxHome">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CcxInstallOptions {
  const dir = hookScriptsDir(o.ccxHome);
  const claudeDir = claudeConfigDir(o.home, env);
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

/** `launchctl print`'s answer for a service that is not loaded (EX_UNAVAILABLE-ish 113, "Could not find service"). */
const LAUNCHCTL_NOT_FOUND = 113;

/**
 * Whether launchd has `service`: `present` (print succeeded, with its text), `absent` (print says it does not
 * exist), or `unknown` (launchctl failed, timed out or answered something else: never read as absence).
 */
async function serviceState(
  deps: Pick<SetupDeps, "exec">,
  service: string,
): Promise<{ state: "present" | "absent" | "unknown"; out: string }> {
  const r = await launchctl(deps, ["print", service]);
  if (r.code === 0) return { state: "present", out: r.out };
  if (r.code === LAUNCHCTL_NOT_FOUND || /could not find service/i.test(r.out)) return { state: "absent", out: r.out };
  return { state: "unknown", out: r.out };
}

export async function runSetup(o: SetupOptions, deps: SetupDeps): Promise<SetupReport> {
  const report = await runSetupSteps(o, deps);
  if (report.prerequisites) {
    report.ready = {
      service: report.daemon?.healthy === true,
      claude: readiness(report.prerequisites).claude,
    };
  }
  return report;
}

async function runSetupSteps(o: SetupOptions, deps: SetupDeps): Promise<SetupReport> {
  const notes: string[] = [];
  const url = `http://127.0.0.1:${o.port}`;
  const health = deps.health ?? defaultHealth;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  ensureCcxHome(o.ccxHome);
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
  const label = checkLabel(o.label ?? LAUNCH_AGENT_LABEL);
  const plistPath = o.plistPath ?? join(o.home, "Library", "LaunchAgents", `${label}.plist`);
  const before = readText(plistPath);
  if (before !== undefined && plistLabel(before) !== label) {
    throw new Error(`${plistPath} belongs to launchd label "${plistLabel(before)}", not "${label}"; not touching it`);
  }
  // Settings: given now, else what the installed agent already has (never silently dropped).
  const kept = before ? plistEnvironment(before) : {};
  const settings: Record<string, string> = {};
  for (const key of PERSISTED_SETTINGS) {
    const value = o.settings?.[key] !== undefined ? o.settings[key] : kept[key];
    if (value) settings[key] = value;
  }
  // No id given or found (setup run from a terminal): keep the app the installed agent names.
  const bundleIds = bundleId !== undefined ? [bundleId] : before ? plistBundleIds(before) : [];
  let helper: SetupReport["helper"];
  if (o.source.kind === "binary" && o.platform === "darwin" && (o.helper ?? label === LAUNCH_AGENT_LABEL)) {
    try {
      helper = installHelper(o.ccxHome, o.source.path);
    } catch (err) {
      // The daemon runs without it; macOS then asks about each program again after updates.
      notes.push(errText(err));
    }
  }
  const plist = renderLaunchAgent({
    executable: executable.path,
    ...(helper ? { helper: helper.path } : {}),
    home: o.home,
    ccxHome: o.ccxHome,
    path: daemonPath(o.home, o.path),
    label,
    settings,
    ...(o.port !== 47800 ? { port: o.port } : {}),
    ...(bundleIds.length ? { associatedBundleIds: bundleIds } : {}),
  });
  let plistStatus: StepStatus = "unchanged";
  if (before !== plist) {
    writeAtomic(plistPath, plist, 0o644);
    plistStatus = before === undefined ? "created" : "updated";
  }

  writeManifest(o.ccxHome, {
    version: 1,
    label,
    plist: plistPath,
    files: [
      executable.path,
      ...Object.keys(HOOK_SCRIPTS).map((n) => join(hooksDir, n)),
      plistPath,
      ...(cli.path && cli.status !== "conflict" ? [cli.path] : []),
    ],
    dirs: [hooksDir, dirname(executable.path)],
  });

  const report: SetupReport = {
    ok: cli.status !== "failed",
    version: o.expect.version,
    build: o.expect.build,
    executable,
    ...(helper ? { helper } : {}),
    hooksDir,
    cli,
    launchAgent: { path: plistPath, status: plistStatus, action: "skipped" },
    notes,
  };

  if (deps.prerequisites) {
    try {
      report.prerequisites = await deps.prerequisites(daemonPath(o.home, o.path));
    } catch (err) {
      notes.push(`could not check tmux / claude: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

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
  const service = `${domain}/${label}`;
  const loaded = (await serviceState(deps, service)).state === "present";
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

  if (action === "reload") {
    await launchctl(deps, ["bootout", service]);
    // launchd lets the old daemon finish first, and refuses the same label until then.
    const gone = Date.now() + BOOTOUT_WAIT_MS;
    while ((await serviceState(deps, service)).state === "present" && Date.now() < gone) await sleep(100);
  }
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
  /** With `purge`: what happened to $CCX_HOME's data. */
  data?: StepStatus;
  notes: string[];
}

export interface UninstallOptions extends Pick<SetupOptions, "home" | "ccxHome" | "uid" | "platform" | "binDir"> {
  /** launchd label of this installation (default dev.ccx.daemon). */
  label?: string;
  /** Its plist (default ~/Library/LaunchAgents/<label>.plist). */
  plistPath?: string;
  /** Also delete ccx's data in $CCX_HOME (database, token, logs, exports, uploads), only when ccx provably owns it. */
  purge?: boolean;
}

/** Text a launchd service (`launchctl print`) or plist shows when it runs this installation's daemon. */
function servesHome(text: string, ccxHome: string): boolean {
  const exe = installedExecutable(ccxHome);
  return (
    text.includes(`CCX_HOME => ${ccxHome}\n`) ||
    text.includes(`program = ${exe}\n`) ||
    plistEnvironment(text).CCX_HOME === ccxHome
  );
}

/** Generated by the daemon (threads/terminal.ts), recognised by their header: removable. */
function isGeneratedTerminalFile(path: string): boolean {
  const head = readText(path)?.slice(0, 200) ?? "";
  return head.includes("ccx claude shim") || head.startsWith("# ccx terminal wrapper");
}

/** What removing one file did: removed, already missing, or failed (with the reason in `notes`). */
type RmResult = "removed" | "missing" | "failed";

/** Unlink a regular file or symlink (never a directory). A failure is noted, never swallowed. */
function rmFile(path: string, notes: string[]): RmResult {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    notes.push(`could not inspect ${path}: ${errText(err)}`);
    return "failed";
  }
  if (!st.isFile() && !st.isSymbolicLink()) {
    notes.push(`${path} is not a file; left in place`);
    return "failed";
  }
  try {
    unlinkSync(path);
    return "removed";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    notes.push(`could not remove ${path}: ${errText(err)}`);
    return "failed";
  }
}

/** rmdir when empty (never recursive). Not empty or missing is fine; any other failure is noted. */
function rmEmptyDir(dir: string, notes?: string[]): boolean {
  try {
    rmdirSync(dir);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
      notes?.push(`could not remove ${dir}: ${errText(err)}`);
    }
    return false;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** How long uninstall waits for launchd to drop a booted-out service (it does so asynchronously). */
const BOOTOUT_WAIT_MS = 5000;

/**
 * `ccx setup --uninstall`. Only this installation is touched: the launchd service is booted out only when it runs
 * this $CCX_HOME's daemon, the plist only when its Label and CCX_HOME match, and only files setup recorded in its
 * manifest (plus the daemon's generated terminal files, recognised by their header) are removed; directories
 * only when empty. The service must be confirmed gone (launchd drops it asynchronously after bootout, so this
 * polls); a failed bootout or a service state launchctl cannot report stops here (the executable and plist stay).
 * Hook scripts stay while Claude Code's settings may still reference them, and without `purge` (running claudes
 * keep the hook commands they started with). A file that cannot be removed makes the
 * result `ok: false` with a note, and the install manifest is kept so a later run can finish.
 */
export async function runUninstall(
  o: UninstallOptions,
  deps: Pick<SetupDeps, "exec" | "installer" | "sleep"> & { bootoutWaitMs?: number },
): Promise<UninstallReport> {
  const notes: string[] = [];
  const report: UninstallReport = {
    ok: true,
    launchAgent: "unchanged",
    executable: "unchanged",
    cli: "unchanged",
    hooksDir: "unchanged",
    globalHooks: "unchanged",
    notes,
  };
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const label = checkLabel(o.label ?? LAUNCH_AGENT_LABEL);
  const manifest = readManifest(o.ccxHome);
  const plistPath = o.plistPath ?? manifest?.plist ?? join(o.home, "Library", "LaunchAgents", `${label}.plist`);
  const plist = readText(plistPath);
  if (plist !== undefined && (plistLabel(plist) !== label || !servesHome(plist, o.ccxHome))) {
    notes.push(`${plistPath} is not this installation's (label ${plistLabel(plist) ?? "?"}); nothing was changed`);
    return { ...report, ok: false, launchAgent: "conflict" };
  }

  if (o.platform === "darwin") {
    const service = `gui/${o.uid}/${label}`;
    const printed = await serviceState(deps, service);
    if (printed.state === "unknown") {
      notes.push(`launchctl cannot tell whether ${service} is loaded (${printed.out.trim()}); nothing was removed`);
      return { ...report, ok: false, launchAgent: "failed" };
    }
    if (printed.state === "present") {
      if (!servesHome(printed.out, o.ccxHome)) {
        notes.push(`launchd service ${service} runs another installation's daemon; not stopping it`);
        return { ...report, ok: false, launchAgent: "conflict" };
      }
      const out = await launchctl(deps, ["bootout", service]);
      // launchd removes the service asynchronously: after a successful bootout, wait (briefly) until print
      // confirms it is gone. A failed bootout is checked once.
      const deadline = Date.now() + (out.code === 0 ? (deps.bootoutWaitMs ?? BOOTOUT_WAIT_MS) : 0);
      let after = await serviceState(deps, service);
      while (after.state !== "absent" && Date.now() < deadline) {
        await sleep(100);
        after = await serviceState(deps, service);
      }
      if (after.state !== "absent") {
        notes.push(
          after.state === "present"
            ? `launchctl bootout ${service} failed (${out.code}): ${out.out.trim()}; nothing else was removed`
            : `launchctl cannot confirm ${service} stopped (${after.out.trim()}); nothing else was removed`,
        );
        return { ...report, ok: false, launchAgent: "failed" };
      }
    }
  }
  let failed = false;
  const rm = (path: string): boolean => {
    const r = rmFile(path, notes);
    if (r === "failed") failed = true;
    return r === "removed";
  };
  if (plist !== undefined) {
    if (rm(plistPath)) report.launchAgent = "removed";
    else if (existsSync(plistPath)) report.launchAgent = "failed";
  }

  const exe = installedExecutable(o.ccxHome);
  try {
    report.cli = removeCliLinks(o.home, exe, o.binDir);
  } catch (err) {
    report.cli = "failed";
    failed = true;
    notes.push(`could not remove the ccx command link: ${errText(err)}`);
  }
  const installed = new Set(manifest?.files ?? [exe]);
  if (installed.has(exe)) {
    if (rm(exe)) report.executable = "removed";
    else if (existsSync(exe)) report.executable = "failed";
  }

  try {
    if (removeHelper(o.ccxHome)) report.executable = "removed";
    rmEmptyDir(helperDir(o.ccxHome), notes);
  } catch (err) {
    failed = true;
    notes.push(`could not remove the helper app: ${errText(err)}`);
  }

  try {
    const installer = deps.installer ?? new SettingsInstaller();
    const res = await installer.uninstall({
      ...globalHooksOptions({ home: o.home, ccxHome: o.ccxHome }),
      dryRun: false,
    });
    if (res.changes.some((c) => c.action === "remove")) report.globalHooks = "removed";
  } catch (err) {
    report.globalHooks = "failed";
    report.ok = false;
    notes.push(`global hooks not removed: ${errText(err)}`);
  }

  const hooks = hookScriptsDir(o.ccxHome);
  const scripts = Object.keys(HOOK_SCRIPTS).map((n) => join(hooks, n));
  // Claudes still running keep the hook commands they started with; the scripts do nothing without the daemon.
  if (report.globalHooks === "failed") {
    notes.push(`kept ${hooks}: Claude Code's settings may still run them`);
  } else if (o.purge) {
    for (const f of scripts) if ((manifest === undefined || installed.has(f)) && rm(f)) report.hooksDir = "removed";
  }
  // The daemon's terminal-tab files.
  const shim = join(o.ccxHome, "shim");
  const shell = join(o.ccxHome, "shell");
  const zsh = join(shell, "zsh");
  const generated = [
    join(shim, "claude"),
    join(shell, "bashrc"),
    ...[".zshenv", ".zprofile", ".zshrc", ".zlogin"].map((n) => join(zsh, n)),
  ];
  for (const f of generated) if (isGeneratedTerminalFile(f) && rm(f)) report.hooksDir = "removed";
  for (const d of [...(report.globalHooks === "failed" || !o.purge ? [] : [hooks]), zsh, shell, shim, dirname(exe)]) {
    rmEmptyDir(d, notes);
  }
  for (const d of manifest?.dirs ?? []) if (d.startsWith(`${o.ccxHome}/`)) rmEmptyDir(d, notes);
  if (failed) {
    report.ok = false;
    notes.push(`kept ${manifestPath(o.ccxHome)} so that running uninstall again can finish`);
  } else rm(manifestPath(o.ccxHome));

  if (o.purge) report.data = purgeData(o.ccxHome, o.home, notes);
  else
    notes.push(
      `kept ${o.ccxHome} data (ccx.db, token, logs, hook scripts); tmux and running claude sessions are untouched`,
    );
  if (report.data === "conflict" || report.data === "failed") report.ok = false;
  return report;
}

/** Data files ccx writes in $CCX_HOME (removed by purge; anything else there stays). */
const DATA_FILES = [
  "ccx.db",
  "ccx.db-wal",
  "ccx.db-shm",
  "token",
  "audit.jsonl",
  "launch-settings.json",
  "launch-statusline.cmd",
  "claude-launch.json",
  "mcp.json",
  "lineage-searched.json",
  HOME_MARKER,
];

/** `$CCX_HOME/logs/<name>`: the daemon's LaunchAgent logs (and rotations). */
const LOG_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.log(\.\d+)?$/;
/** Ids as ccx makes them (ids.ts): prefix + 26 lowercase Crockford base32 characters. */
const PROJECT_DIR = /^prj_[0-9a-hjkmnp-tv-z]{26}$/;
const THREAD_DIR = /^thr_[0-9a-hjkmnp-tv-z]{26}$/;
/** hooks/exports.ts exportFileStem: `2026-12-15T01-23-45-678Z.md`, `…-1.md` for a collision. */
const EXPORT_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d{1,3})?\.md$/;
/** A long prompt (threads/launch.ts): `<thread id>-<uuid>`. */
const PROMPT_FILE = /^thr_[0-9a-hjkmnp-tv-z]{26}-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What zsh writes into ccx's ZDOTDIR (`$CCX_HOME/shell/zsh`): history (/etc/zshrc's HISTFILE), completion dumps. */
const ZSH_STATE = /^\.(zsh_history|zcompdump.*|zsh_sessions)$/;

/** A real directory (not a symlink to one). */
function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A regular file (not a symlink). */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Delete ccx's data, only in a $CCX_HOME ccx provably owns (its marker file, or its database and token) and never
 * a protected root ($HOME, /, a top-level folder). Only files in the exact layout ccx writes: known top-level
 * files, `logs/<name>.log`, `exports/<prj_id>/<thr_id>/<timestamp>.md`, `uploads/<group>/<ms>-<hex>/<name>`,
 * `prompts/<thr_id>-<uuid>`, and zsh's state in ccx's own ZDOTDIR.
 * A symlink is never followed (a symlinked `logs` or `exports` is left alone); directories only when empty,
 * $CCX_HOME last.
 */
function purgeData(ccxHome: string, home: string, notes: string[]): StepStatus {
  const dir = resolve(ccxHome);
  const unsafe = new Set(["/", resolve(home), dirname(resolve(home)), "/Users", "/tmp", "/private/tmp", "/var"]);
  const owned =
    isRealDir(dir) &&
    (isRegularFile(join(dir, HOME_MARKER)) ||
      (isRegularFile(join(dir, "ccx.db")) && isRegularFile(join(dir, "token"))));
  if (unsafe.has(dir) || dir.split("/").length < 3 || !owned) {
    notes.push(`not deleting ${dir}: it is not a ccx data folder ccx can prove it owns`);
    return "conflict";
  }
  let failed = false;
  const rm = (path: string) => {
    if (isRegularFile(path) && rmFile(path, notes) === "failed") failed = true;
  };
  for (const name of readdirSafe(dir)) {
    if (/^audit\.jsonl(\.\d+)?$/.test(name) || DATA_FILES.includes(name)) rm(join(dir, name));
  }
  const logs = join(dir, "logs");
  if (isRealDir(logs)) {
    for (const name of readdirSafe(logs)) if (LOG_FILE.test(name)) rm(join(logs, name));
    rmEmptyDir(logs, notes);
  }
  const exports = join(dir, "exports");
  if (isRealDir(exports)) {
    for (const project of readdirSafe(exports)) {
      const pdir = join(exports, project);
      if (!PROJECT_DIR.test(project) || !isRealDir(pdir)) continue;
      for (const thread of readdirSafe(pdir)) {
        const tdir = join(pdir, thread);
        if (!THREAD_DIR.test(thread) || !isRealDir(tdir)) continue;
        for (const name of readdirSafe(tdir)) if (EXPORT_FILE.test(name)) rm(join(tdir, name));
        rmEmptyDir(tdir, notes);
      }
      rmEmptyDir(pdir, notes);
    }
    rmEmptyDir(exports, notes);
  }
  // Files sent from a phone or a Mac: `uploads/<thread id or "drops">/<ms>-<hex>/<name>` (files/service.ts).
  const uploads = join(dir, "uploads");
  if (isRealDir(uploads)) {
    for (const group of readdirSafe(uploads)) {
      const gdir = join(uploads, group);
      if (!isRealDir(gdir)) continue;
      for (const upload of readdirSafe(gdir)) {
        const udir = join(gdir, upload);
        if (!UPLOAD_DIR_RE.test(upload) || !isRealDir(udir)) continue;
        for (const name of readdirSafe(udir)) rm(join(udir, name));
        rmEmptyDir(udir, notes);
      }
      rmEmptyDir(gdir, notes);
    }
    rmEmptyDir(uploads, notes);
  }
  // Long prompts on their way to a claude (threads/launch.ts); one that never started leaves its file.
  const prompts = join(dir, "prompts");
  if (isRealDir(prompts)) {
    for (const name of readdirSafe(prompts)) if (PROMPT_FILE.test(name)) rm(join(prompts, name));
    rmEmptyDir(prompts, notes);
  }
  // Terminal tabs: zsh state in ccx's ZDOTDIR (the generated wrapper files went with uninstall).
  const shell = join(dir, "shell");
  const zsh = join(shell, "zsh");
  if (isRealDir(shell) && isRealDir(zsh)) {
    for (const name of readdirSafe(zsh)) {
      if (!ZSH_STATE.test(name)) continue;
      const p = join(zsh, name);
      if (isRealDir(p)) {
        // Apple Terminal's per-session history folder: its own files only, one level.
        for (const f of readdirSafe(p)) rm(join(p, f));
        rmEmptyDir(p, notes);
      } else rm(p);
    }
    rmEmptyDir(zsh, notes);
    rmEmptyDir(shell, notes);
  }
  if (failed) return "failed";
  if (rmEmptyDir(dir, notes)) return "removed";
  notes.push(`${dir} still holds files ccx does not recognise: left in place (${readdirSafe(dir).join(", ")})`);
  return "updated";
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
