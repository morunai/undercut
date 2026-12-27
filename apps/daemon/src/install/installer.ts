/**
 * `ccx install` / `ccx uninstall` (SPEC §4.2, §4.4, §4.5 as amended): the `Installer` contract on top of
 * the packages/hooks installer library. Dry run by default; every write is planned first, backed up and
 * atomic, and uninstall restores the settings file exactly.
 *
 * What gets written (DECISIONS 2026-12-13, ADR 0001 §3.4, Q7, Q14, D15, D33, D34, D35):
 * - user settings: one ccx matcher group per HOOK_REGISTRATIONS entry, appended after the user's own
 *   (Orca/plugin) hooks; PreToolUse/PostToolUse match `Agent|Task|Bash`; PermissionRequest matches `*`
 *   with `timeout: 600` and runs the blocking `ccx-permission-hook`; `statusLine.command` wrapped by
 *   `ccx-statusline` (original stashed in $CCX_HOME);
 * - the global CLAUDE.md line "If the `rename_thread` tool is available, …" (Q14);
 * - `$CCX_HOME/mcp.json`, the `--mcp-config` file for ccx-launched claude (never `claude mcp add`);
 * - only with `harden`: `permissions.deny` Read/Edit rules for $CCX_HOME (ADR 0002 H6).
 * Never: `--permission-mode`/`defaultMode` (Q9), MCP allow rules (Q13), trust flags (Q12), persistent
 * allow rules (ADR 0002 D15).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type ApplyResult,
  applyPlan,
  defaultBinDir,
  defaultMcpSpec,
  defaultPerl,
  defaultShell,
  ensureHookScripts,
  getStatus,
  HARDEN_STASH,
  HOOK_EVENTS,
  InstallerError,
  isCompiledBinary,
  LAUNCH_STATUSLINE_CMD,
  launchSettingsPath,
  launchStatusline,
  MCP_CONFIG_FILE,
  type McpServerSpec,
  mcpConfigPath,
  type Options,
  type Plan,
  planInstall,
  planUninstall,
  renderLaunchSettings,
  renderMcpConfig,
  renderPlan,
  resolveOptions,
  STASH_CMD,
  STASH_JSON,
  type Status,
} from "@ccx/hooks";
import { LIVE_TEXT_HOOK, LIVE_TEXT_MIN_CLAUDE_VERSION } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { InstallChange, Installer, InstallOptions, InstallReport } from "../interfaces";
import { compareVersions } from "./doctor";

export {
  launchSettingsPath,
  MCP_CONFIG_FILE,
  type McpServerSpec,
  mcpConfigPath,
  renderLaunchSettings,
  renderMcpConfig,
} from "@ccx/hooks";

/** Options beyond the `InstallOptions` contract (all optional; defaults match SPEC). */
export interface CcxInstallOptions extends InstallOptions {
  /** Global CLAUDE.md to carry the Q14 line; undefined = leave CLAUDE.md alone. */
  claudeMdPath?: string;
  /** Wrap statusLine (default true). */
  statusline?: boolean;
  /** MCP server for `$CCX_HOME/mcp.json`; `false` = do not manage it. Default: this bun + packages/mcp. */
  mcp?: McpServerSpec | false;
  /** Interpreter for the hook scripts (default /bin/dash when present). `null` = run via shebang. */
  shell?: string | null;
}

/** Where the hook scripts are extracted to: `$CCX_HOME/hooks` (see hookScriptsDir). */
export function hookScriptsDir(ccxHome: string): string {
  return join(ccxHome, "hooks");
}

/**
 * Hook scripts (ccx-hook, ccx-permission-hook, ccx-statusline): packages/hooks/bin when run from source; the
 * self-contained binary writes its embedded copies to `$CCX_HOME/hooks` (pass `ccxHome`) and uses those.
 */
export function defaultHookBins(
  ccxHome?: string,
  compiled = isCompiledBinary(),
): { hookBin: string; statuslineBin: string } {
  // Pure: resolving where the hooks live never writes them (dry runs, doctor, another version's CLI).
  const dir = compiled && ccxHome ? hookScriptsDir(ccxHome) : defaultBinDir();
  return { hookBin: join(dir, "ccx-hook"), statuslineBin: join(dir, "ccx-statusline") };
}

/**
 * defaultHookBins, after writing the embedded scripts out when this is the compiled binary. Only for an
 * authorised installation step: daemon start, `ccx setup`, `ccx install --apply`.
 */
export function extractHookBins(
  ccxHome?: string,
  compiled = isCompiledBinary(),
): { hookBin: string; statuslineBin: string } {
  if (compiled && ccxHome) ensureHookScripts(hookScriptsDir(ccxHome));
  return defaultHookBins(ccxHome, compiled);
}

/** `$CLAUDE_CONFIG_DIR` or `<home>/.claude`. */
export function claudeConfigDir(home: string, env: Readonly<Record<string, string | undefined>> = {}): string {
  return env.CLAUDE_CONFIG_DIR || join(home, ".claude");
}

/** The hooks library works on one bin directory; the contract names two scripts, which must share it. */
function binDirOf(opts: InstallOptions): string {
  const dir = dirname(opts.hookBin);
  if (basename(opts.hookBin) !== "ccx-hook" || opts.statuslineBin !== join(dir, "ccx-statusline")) {
    throw new CcxError(
      "bad_request",
      `hookBin and statuslineBin must be ccx-hook and ccx-statusline in one directory (got ${opts.hookBin}, ${opts.statuslineBin})`,
    );
  }
  return dir;
}

export function toLibOptions(opts: CcxInstallOptions): Options {
  const mcp = opts.mcp === undefined ? defaultMcpSpec() : opts.mcp;
  return resolveOptions({
    settingsPath: opts.settingsPath ?? join(opts.home, ".claude", "settings.json"),
    ccxHome: opts.ccxHome,
    binDir: binDirOf(opts),
    shell: opts.shell === undefined ? defaultShell() : opts.shell,
    statusline: opts.statusline ?? true,
    ...(opts.claudeMdPath ? { claudeMdPath: opts.claudeMdPath } : {}),
    ...(mcp ? { mcp } : {}),
    ...(opts.harden ? { harden: true } : {}),
  });
}

function hookDescription(spec: (typeof HOOK_EVENTS)[number]): string {
  const parts = [spec.matcher !== undefined ? `matcher ${spec.matcher}` : undefined, `timeout ${spec.timeout}`];
  return `hook ${spec.event} (${parts.filter(Boolean).join(", ")})`;
}

function fileDescription(path: string, opts: Options): string {
  if (path === opts.settingsPath) return "Claude Code user settings";
  if (path === opts.claudeMdPath) return "CLAUDE.md rename_thread line (Q14)";
  const name = basename(path);
  if (name === MCP_CONFIG_FILE) return "MCP config for claude --mcp-config";
  if (name === STASH_JSON || name === STASH_CMD) return "original statusLine stash";
  if (name === HARDEN_STASH) return "record of the --harden deny rules";
  return name;
}

/** One line per touched file plus one per hook / statusline entry in the settings file. */
export function describePlan(
  kind: "install" | "uninstall",
  plan: Plan,
  before: Status,
  opts: Options,
): InstallChange[] {
  const out: InstallChange[] = [];
  const settingsTouched = plan.changes.some((c) => c.path === opts.settingsPath);
  for (const spec of HOOK_EVENTS) {
    const ev = before.events.find((e) => e.event === spec.event);
    let action: InstallChange["action"] = "unchanged";
    if (kind === "install") action = !ev?.installed ? "add" : ev.current ? "unchanged" : "update";
    else if (ev?.installed && settingsTouched) action = "remove";
    out.push({ path: opts.settingsPath, action, description: hookDescription(spec) });
  }
  if (opts.statusline) {
    const wrapped = before.statusline !== "not-wrapped";
    const action: InstallChange["action"] =
      kind === "install" ? (wrapped ? "unchanged" : "add") : wrapped && settingsTouched ? "remove" : "unchanged";
    out.push({ path: opts.settingsPath, action, description: "statusLine wrapped by ccx-statusline" });
  }
  for (const c of plan.changes) {
    if (c.path === opts.settingsPath) continue;
    const action: InstallChange["action"] = c.before === null ? "add" : c.after === null ? "remove" : "update";
    out.push({ path: c.path, action, description: fileDescription(c.path, opts) });
  }
  return out;
}

export interface InstallResult extends InstallReport {
  /** Unified diff of every planned change (empty when nothing changes). */
  diff: string;
  notes: string[];
  applied?: ApplyResult;
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InstallerError) throw new CcxError("conflict", err.message, { cause: err });
    throw err;
  }
}

function run(kind: "install" | "uninstall", opts: CcxInstallOptions, dryRun: boolean): InstallResult {
  return wrap(() => {
    const lib = toLibOptions(opts);
    const before = getStatus(lib);
    const plan = kind === "install" ? planInstall(lib) : planUninstall(lib);
    const report: InstallResult = {
      changes: describePlan(kind, plan, before, lib),
      diff: renderPlan(plan),
      notes: plan.notes,
    };
    if (dryRun || plan.changes.length === 0) return report;
    const applied = applyPlan(plan);
    const backupPath = applied.backups.find((b) => b.startsWith(lib.settingsPath)) ?? applied.backups[0];
    return { ...report, applied, ...(backupPath ? { backupPath } : {}) };
  });
}

/** `Installer` (interfaces.ts) backed by packages/hooks. */
export class SettingsInstaller implements Installer {
  async install(opts: CcxInstallOptions): Promise<InstallResult> {
    return run("install", opts, opts.dryRun ?? false);
  }

  async uninstall(opts: CcxInstallOptions): Promise<InstallResult> {
    return run("uninstall", opts, opts.dryRun ?? false);
  }

  /** What install would change (always a dry run). */
  async status(opts: CcxInstallOptions): Promise<InstallResult> {
    return run("install", opts, true);
  }
}

/** Installation state for `ccx doctor`. */
export function installStatus(opts: CcxInstallOptions): Status {
  return wrap(() => getStatus(toLibOptions(opts)));
}

/**
 * For the launcher: make sure `$CCX_HOME/mcp.json` exists and is current (0600), and return its path for
 * `claude --mcp-config <path>`. Idempotent; never touches Claude Code's own config (no `claude mcp add`).
 */
export function ensureMcpConfig(ccxHome: string, spec: McpServerSpec = defaultMcpSpec()): string {
  return ensureFile(ccxHome, mcpConfigPath(ccxHome), renderMcpConfig(spec));
}

/** Write `path` (0600) with `want` unless it already holds exactly that. */
function ensureFile(ccxHome: string, path: string, want: string): string {
  mkdirSync(ccxHome, { recursive: true, mode: 0o700 });
  let have: string | null = null;
  try {
    have = readFileSync(path, "utf8");
  } catch {
    have = null;
  }
  const plan: Plan = { changes: [], notes: [] };
  if (have !== want) plan.changes.push({ path, before: have, after: want, backup: false, mode: 0o600 });
  wrap(() => applyPlan(plan));
  return path;
}

/**
 * For the launcher: `$CCX_HOME/launch-settings.json`, the `claude --settings` file carrying ccx's hooks for
 * every claude the daemon starts (docs/architecture/daemon.md "Hooks for managed threads"). Same scripts as
 * `ccx install`, marked with LAUNCH_HOOK_ARG; a global install stands down in those processes.
 *
 * It also carries the statusline relay, so the app gets context and rate-limit meters without `ccx install`:
 * the relay runs the user's own statusLine command (copied to LAUNCH_STATUSLINE_CMD), so the TUI shows what it
 * showed. Called before every launch: a statusline the user changed applies to the next claude.
 *
 * `claudeVersion`: the installed claude's, when known. New enough, it also reports replies while it writes them.
 */
export function ensureLaunchSettings(
  ccxHome: string,
  opts: { binDir?: string; shell?: string | null; userSettingsPath?: string; claudeVersion?: string } = {},
): string {
  // Not known yet right after the daemon started: what the last run found out still holds.
  const liveText = opts.claudeVersion
    ? compareVersions(opts.claudeVersion, LIVE_TEXT_MIN_CLAUDE_VERSION) >= 0
    : readText(launchSettingsPath(ccxHome)).includes(`"${LIVE_TEXT_HOOK.event}"`);
  const binDir = opts.binDir ?? defaultBinDir();
  const shell = opts.shell === undefined ? defaultShell() : opts.shell;
  const run = { binDir, shell, perl: opts.shell === undefined ? defaultPerl() : null };
  const userSettingsPath =
    opts.userSettingsPath ?? join(claudeConfigDir(process.env.HOME ?? homedir(), process.env), "settings.json");
  const { statusLine, originalCommand, managed } = launchStatusline(run, readUserSettings(userSettingsPath));
  // Claudes already running keep the relay of their launch: after `ccx install` they run the stashed original.
  const command = managed ? readText(join(ccxHome, STASH_CMD)) : originalCommand === null ? "" : `${originalCommand}\n`;
  ensureFile(ccxHome, join(ccxHome, LAUNCH_STATUSLINE_CMD), command);
  return ensureFile(ccxHome, launchSettingsPath(ccxHome), renderLaunchSettings(run, statusLine, liveText));
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** The user's settings.json, parsed; undefined when missing or not JSON (then: no statusLine of theirs to run). */
function readUserSettings(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
