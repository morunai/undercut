// ccx installer library (SPEC §4.2, §4.4, §4.5).
//
// Merges ccx hook entries + the statusline wrapper into a Claude Code
// settings.json, and optionally the SPEC §4.5 line into a CLAUDE.md, without
// disturbing anything else. Everything is path-configurable; nothing here
// knows about the real ~/.claude or ~/.ccx unless the caller passes them.
//
// Model: plan first (pure: read files, compute new contents), then apply
// (backup + atomic write). Dry-run = plan + renderDiff.

import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  HOOK_REGISTRATIONS,
  type HookRegistration,
  LAUNCH_HOOK_ARG,
  LAUNCH_SETTINGS_FILE,
  LIVE_TEXT_HOOK,
  PERMISSION_HOOK_TIMEOUT_SEC,
  TURN_FAILED_HOOK,
} from "@ccx/protocol";
import { isCompiledBinary } from "./scripts";

/** Every ccx-owned command string ends with this shell comment. Uninstall keys off it. */
export const MANAGED_MARKER = "# ccx:managed";

/**
 * Claude Code `timeout` (seconds) of the non-blocking hooks: a backstop only. The scripts themselves
 * give up after HOOK_TOTAL_TIMEOUT_MS (0.3 s connect / 0.5 s total, ADR 0002 D14, S14).
 */
export const HOOK_TIMEOUT_S = 5;

/** Script that runs a registration: the fire-and-forget transport or the blocking permission hook. */
export type HookScript = "ccx-hook" | "ccx-permission-hook";

export interface HookEventSpec {
  event: HookRegistration["event"];
  /** Tool-name matcher (tool events only). */
  matcher?: string;
  /** Claude Code hook `timeout` in seconds. */
  timeout: number;
  script: HookScript;
}

/**
 * Hooks `ccx install` registers: HOOK_REGISTRATIONS from @ccx/protocol (SPEC §4.2 as amended, ADR 0001
 * §3.4, Q3, Q4, Q7). PreToolUse/PostToolUse match `Agent|Task|Bash`; PermissionRequest (`*`) is the only
 * blocking hook, with Claude Code's timeout at 600 s (DECISIONS 2026-12-13, D15).
 */
export const HOOK_EVENTS: readonly HookEventSpec[] = HOOK_REGISTRATIONS.map(eventSpec);

/** Never installed for the user's own claudes: launch settings only (`renderLaunchSettings` with `liveText`). */
export const LIVE_TEXT_EVENT: HookEventSpec = eventSpec(LIVE_TEXT_HOOK);
/** The same: only for a claude new enough for LIVE_TEXT_EVENT. */
export const TURN_FAILED_EVENT: HookEventSpec = eventSpec(TURN_FAILED_HOOK);

function eventSpec(r: HookRegistration): HookEventSpec {
  return {
    event: r.event,
    ...(r.matcher !== undefined ? { matcher: r.matcher } : {}),
    timeout: r.timeoutSec ?? (r.blocking ? PERMISSION_HOOK_TIMEOUT_SEC : HOOK_TIMEOUT_S),
    script: r.blocking ? "ccx-permission-hook" : "ccx-hook",
  };
}

export const CLAUDE_MD_BEGIN = "<!-- ccx:begin rename-thread -->";
export const CLAUDE_MD_END = "<!-- ccx:end rename-thread -->";
/**
 * SPEC §4.5 as amended by Q14: sessions not launched by ccx have no ccx MCP tools but still read the
 * global CLAUDE.md, so the line is conditional.
 */
export const CLAUDE_MD_LINE =
  "If the `rename_thread` tool is available, call it with a short title after you understand the task.";
const CLAUDE_MD_BLOCK = `${CLAUDE_MD_BEGIN}\n${CLAUDE_MD_LINE}\n${CLAUDE_MD_END}`;

export const STASH_JSON = "statusline.original.json";
export const STASH_CMD = "statusline.original.cmd";
/** `$CCX_HOME/mcp.json`: the `--mcp-config` file the daemon passes to every claude it launches (D33). */
export const MCP_CONFIG_FILE = "mcp.json";
/** Name of the stdio server in the MCP config; Claude Code names the tools `mcp__ccx__<tool>`. */
export const MCP_SERVER_NAME = "ccx";
/** Record of the `permissions.deny` rules `--harden` added (H6), so uninstall removes exactly those. */
export const HARDEN_STASH = "harden.json";

export class InstallerError extends Error {}

/** How claude starts the ccx MCP server (packages/mcp). */
export interface McpServerSpec {
  /** Absolute path of the bun binary (or of the self-contained `ccx` binary when `args` is set). */
  bun: string;
  /** Absolute path of packages/mcp/src/index.ts (run with `bun run`). Ignored when `args` is set. */
  entry: string;
  /** Run `bun` with exactly these arguments instead (the compiled binary: `["mcp"]`). */
  args?: string[];
}

export interface Options {
  /** Claude Code settings.json to edit. */
  settingsPath: string;
  /** ccx home (stash for the original statusline, mcp.json). */
  ccxHome: string;
  /** Directory holding ccx-hook / ccx-permission-hook / ccx-statusline (absolute). */
  binDir: string;
  /** Interpreter prefix for hook commands ("/bin/dash" is fastest on macOS); null = run the script directly. */
  shell: string | null;
  /** Wrap statusLine (default true). */
  statusline: boolean;
  /** Also manage the SPEC §4.5 line in this CLAUDE.md. */
  claudeMdPath?: string;
  /** Also write `$CCX_HOME/mcp.json` for `claude --mcp-config` (never `claude mcp add`). */
  mcp?: McpServerSpec;
  /** H6 opt-in: `permissions.deny` Read/Edit rules for `$CCX_HOME/**`. */
  harden?: boolean;
}

export function defaultCcxHome(env: Record<string, string | undefined> = process.env): string {
  return env.CCX_HOME || join(env.HOME || homedir(), ".ccx");
}

export function defaultSettingsPath(env: Record<string, string | undefined> = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  return join(dir, "settings.json");
}

export function defaultBinDir(): string {
  const dir = resolve(import.meta.dir, "..", "bin");
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** bun running this code + packages/mcp/src/index.ts of the same checkout. */
export function defaultMcpSpec(): McpServerSpec {
  // The self-contained binary serves MCP itself (`ccx mcp`).
  if (isCompiledBinary()) return { bun: process.execPath, entry: "", args: ["mcp"] };
  const entry = resolve(import.meta.dir, "..", "..", "mcp", "src", "index.ts");
  let real = entry;
  try {
    real = realpathSync(entry);
  } catch {}
  return { bun: process.execPath, entry: real };
}

export function defaultShell(): string | null {
  return existsSync("/bin/dash") ? "/bin/dash" : null;
}

/** What runs `ccx-relay`, where macOS still has it. Not on Linux: the numbers of its system calls are those of macOS. */
export function defaultPerl(): string | null {
  return process.platform === "darwin" && existsSync("/usr/bin/perl") ? "/usr/bin/perl" : null;
}

export function resolveOptions(partial: Partial<Options> & { settingsPath?: string }): Options {
  return {
    settingsPath: resolve(partial.settingsPath ?? defaultSettingsPath()),
    ccxHome: resolve(partial.ccxHome ?? defaultCcxHome()),
    binDir: resolve(partial.binDir ?? defaultBinDir()),
    shell: partial.shell === undefined ? defaultShell() : partial.shell,
    statusline: partial.statusline ?? true,
    ...(partial.claudeMdPath ? { claudeMdPath: resolve(partial.claudeMdPath) } : {}),
    ...(partial.mcp
      ? {
          mcp: partial.mcp.args
            ? { bun: resolve(partial.mcp.bun), entry: "", args: [...partial.mcp.args] }
            : { bun: resolve(partial.mcp.bun), entry: resolve(partial.mcp.entry) },
        }
      : {}),
    ...(partial.harden ? { harden: true } : {}),
  };
}

/** POSIX single-quote a string for sh. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

function envPrefix(opts: Options): string {
  // Hooks/statusline inherit Claude's env; only pin CCX_HOME when it differs
  // from what the scripts would compute on their own.
  return opts.ccxHome === resolve(defaultCcxHome({ HOME: process.env.HOME })) ? "" : `CCX_HOME=${shq(opts.ccxHome)} `;
}

/**
 * A script that is gone (an uninstall, a deleted checkout) exits 0, as the scripts themselves do: Claude Code reads
 * exit 2 as "block", and a claude keeps the commands it started with. `exec`: no extra process. `guard: false` is
 * the form older versions wrote, still recognised as current.
 */
function scriptRun(opts: Pick<Options, "binDir" | "shell">, name: string, env = "", guard = true): string {
  const script = shq(join(opts.binDir, name));
  const run = opts.shell ? `${shq(opts.shell)} ${script}` : script;
  return guard ? `[ ! -r ${script} ] || ${env}exec ${run}` : `${env}${run}`;
}

export function hookCommand(opts: Options, event: string, guard = true): string {
  const spec = HOOK_EVENTS.find((s) => s.event === event);
  if (spec?.script === "ccx-permission-hook")
    return `${scriptRun(opts, spec.script, envPrefix(opts), guard)} ${MANAGED_MARKER}`;
  return `${scriptRun(opts, "ccx-hook", envPrefix(opts), guard)} ${event} ${MANAGED_MARKER}`;
}

export function statuslineCommand(opts: Options): string {
  return `${scriptRun(opts, "ccx-statusline", envPrefix(opts))} ${MANAGED_MARKER}`;
}

/** For `launch*`: `perl` runs ccx-relay without the shell script in front of it (which would start it anyway). */
type LaunchOptions = Pick<Options, "binDir" | "shell"> & { perl?: string | null };

function relayRun(opts: LaunchOptions, args: string): string {
  const relay = shq(join(opts.binDir, "ccx-relay"));
  return `[ ! -r ${relay} ] || PERL_BADLANG=0 exec ${shq(opts.perl as string)} -t ${relay} ${args}`;
}

/**
 * Hook command of the `--settings` file the daemon passes to every claude it launches: the same scripts as
 * `ccx install`, plus LAUNCH_HOOK_ARG so a globally installed copy can stand down (LAUNCH_HOOKS_ENV, see
 * @ccx/protocol). No env prefix: the hooks inherit CCX_HOME / CCX_DAEMON_URL / CCX_THREAD_ID from claude.
 */
export function launchHookCommand(opts: LaunchOptions, event: string): string {
  const spec = [LIVE_TEXT_EVENT, TURN_FAILED_EVENT, ...HOOK_EVENTS].find((s) => s.event === event);
  if (!spec) throw new InstallerError(`unknown hook event ${event}`);
  if (opts.perl && spec.script === "ccx-hook") return relayRun(opts, `${event} ${LAUNCH_HOOK_ARG}`);
  const run = scriptRun(opts, spec.script);
  return spec.script === "ccx-permission-hook" ? `${run} ${LAUNCH_HOOK_ARG}` : `${run} ${event} ${LAUNCH_HOOK_ARG}`;
}

/**
 * What runs a hook of the `--settings` file. `noShell`: as Claude Code's exec form (`args`, 2.1.139 or newer), which
 * saves the /bin/sh around the command, about half of what a hook costs. The command is ccx-relay itself and not
 * perl: a claude that does not know `args` then runs it without an event, which does nothing, while perl would read
 * the hook's JSON as a program, and `perl <missing file>` exits 2, which Claude Code reads as "block". The permission
 * hook and the statusline, which has no exec form, stay as they are.
 */
export function launchHook(opts: LaunchOptions, event: string, noShell: boolean): { command: string; args?: string[] } {
  if (!noShell || !opts.perl || event === "PermissionRequest") return { command: launchHookCommand(opts, event) };
  return { command: join(opts.binDir, "ccx-relay"), args: [event, LAUNCH_HOOK_ARG] };
}

/** The user's statusLine command for the launch wrapper (`ccx-statusline --ccx-launch`), under $CCX_HOME. */
export const LAUNCH_STATUSLINE_CMD = "launch-statusline.cmd";

/** statusLine command of the `--settings` file: the relay, which then runs LAUNCH_STATUSLINE_CMD. */
export function launchStatuslineCommand(opts: LaunchOptions): string {
  if (opts.perl) return relayRun(opts, `--statusline ${LAUNCH_HOOK_ARG}`);
  return `${scriptRun(opts, "ccx-statusline")} ${LAUNCH_HOOK_ARG}`;
}

/**
 * What the `--settings` file does with the statusline, given the user's settings.json (parsed; anything else is
 * treated as having no statusLine). `--settings` replaces the user's statusLine, so the relay runs the user's
 * command itself (LAUNCH_STATUSLINE_CMD), with the same other fields (padding…): the TUI shows what it showed.
 * - The user's statusLine is already the ccx wrapper (`ccx install`): leave it alone (it relays already); `managed`
 *   says so, and the launch command file then gets the stashed original, for claudes started before the install.
 * - A statusLine that is not a command (a future type): leave it alone, no relay.
 * - No statusLine: relay only (prints nothing, as `ccx install` does).
 */
export function launchStatusline(
  opts: LaunchOptions,
  userSettings: unknown,
): { statusLine?: Obj; originalCommand: string | null; managed?: true } {
  const cur = isObj(userSettings) ? userSettings.statusLine : undefined;
  if (isManagedCommand(cur)) return { originalCommand: null, managed: true };
  const command = launchStatuslineCommand(opts);
  if (cur === undefined || cur === null) return { statusLine: { type: "command", command }, originalCommand: null };
  if (!isObj(cur) || (cur.type !== undefined && cur.type !== "command") || typeof cur.command !== "string") {
    return { originalCommand: null };
  }
  return { statusLine: { ...cur, type: "command", command }, originalCommand: cur.command };
}

/**
 * `{"hooks": …, "statusLine"?: …}` for `claude --settings` (HOOK_REGISTRATIONS; launchStatusline). `liveText`: also
 * LIVE_TEXT_HOOK and TURN_FAILED_HOOK, and hooks without a shell, for a claude known to be new enough
 * (LIVE_TEXT_MIN_CLAUDE_VERSION).
 */
export function renderLaunchSettings(opts: LaunchOptions, statusLine?: Obj, liveText = false): string {
  const hooks: Record<string, unknown[]> = {};
  for (const spec of liveText ? [...HOOK_EVENTS, LIVE_TEXT_EVENT, TURN_FAILED_EVENT] : HOOK_EVENTS) {
    const hook = { type: "command", ...launchHook(opts, spec.event, liveText), timeout: spec.timeout };
    hooks[spec.event] = [spec.matcher !== undefined ? { matcher: spec.matcher, hooks: [hook] } : { hooks: [hook] }];
  }
  return `${JSON.stringify(statusLine ? { hooks, statusLine } : { hooks }, null, 2)}\n`;
}

export function launchSettingsPath(ccxHome: string): string {
  return join(ccxHome, LAUNCH_SETTINGS_FILE);
}

/**
 * The `--mcp-config` JSON (shape verified in ADR 0001 §3.11 / tmux-io §3.2). No token and no env: the
 * server inherits CCX_THREAD_ID / CCX_DAEMON_URL / CCX_HOME from claude and reads the token file itself.
 * `--cwd` + `--no-env-file` keep bun from loading a `bunfig.toml` (preload) or `.env` from the
 * repository claude runs in.
 */
export function renderMcpConfig(spec: McpServerSpec): string {
  const config = {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        command: spec.bun,
        args: spec.args ?? [`--cwd=${dirname(dirname(spec.entry))}`, "--no-env-file", "run", spec.entry],
      },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function mcpConfigPath(ccxHome: string): string {
  return join(ccxHome, MCP_CONFIG_FILE);
}

/** H6: best-effort deny rules for the token directory (they do not stop `Bash(cat …)`). */
export function hardenRules(ccxHome: string): string[] {
  // Claude Code permission paths: `//abs` = absolute from the filesystem root.
  const abs = `/${resolve(ccxHome)}/**`;
  return [`Read(${abs})`, `Edit(${abs})`];
}

// ---------------------------------------------------------------------------
// JSON helpers

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function isManagedCommand(v: unknown): boolean {
  return isObj(v) && typeof v.command === "string" && v.command.trimEnd().endsWith(MANAGED_MARKER);
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function detectIndent(text: string): string | number {
  const m = /^[ \t]*\{\s*?\n([ \t]+)\S/m.exec(text);
  return m?.[1] ?? 2;
}

function serialize(value: Json, original: string | null): string {
  const indent = original ? detectIndent(original) : 2;
  const trailingNewline = original === null || original.endsWith("\n");
  return JSON.stringify(value, null, indent) + (trailingNewline ? "\n" : "");
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new InstallerError(`cannot read ${path}: ${(e as Error).message}`);
  }
}

function parseSettings(path: string, text: string | null): Obj {
  if (text === null || text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new InstallerError(`refusing to touch ${path}: not valid JSON (${(e as Error).message})`);
  }
  if (!isObj(parsed)) throw new InstallerError(`refusing to touch ${path}: top level is not a JSON object`);
  if (parsed.hooks !== undefined) {
    if (!isObj(parsed.hooks)) throw new InstallerError(`refusing to touch ${path}: "hooks" is not an object`);
    for (const [ev, groups] of Object.entries(parsed.hooks)) {
      if (!Array.isArray(groups)) throw new InstallerError(`refusing to touch ${path}: hooks.${ev} is not an array`);
    }
  }
  if (parsed.statusLine !== undefined && !isObj(parsed.statusLine))
    throw new InstallerError(`refusing to touch ${path}: "statusLine" is not an object`);
  if (parsed.permissions !== undefined && !isObj(parsed.permissions))
    throw new InstallerError(`refusing to touch ${path}: "permissions" is not an object`);
  return parsed;
}

/** Remove ccx-managed hook commands from one event's matcher groups; drops groups we emptied. */
function stripManaged(groups: Json[]): Json[] {
  const out: Json[] = [];
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.hooks) || !g.hooks.some(isManagedCommand)) {
      out.push(g);
      continue;
    }
    const kept = g.hooks.filter((h) => !isManagedCommand(h));
    if (kept.length > 0) out.push({ ...g, hooks: kept });
  }
  return out;
}

function desiredGroup(opts: Options, spec: HookEventSpec, guard = true): Obj {
  const hook: Obj = { type: "command", command: hookCommand(opts, spec.event, guard), timeout: spec.timeout };
  return spec.matcher !== undefined ? { matcher: spec.matcher, hooks: [hook] } : { hooks: [hook] };
}

// ---------------------------------------------------------------------------
// Plans

export interface FileChange {
  path: string;
  /** Contents when planned (null = did not exist). Re-checked before writing. */
  before: string | null;
  /** New contents (null = delete). */
  after: string | null;
  /** Take a timestamped backup of `before` first. */
  backup: boolean;
  /** Mode for newly created files. */
  mode: number;
}

export interface Plan {
  changes: FileChange[];
  notes: string[];
}

interface Stash {
  version: 1;
  settingsPath: string;
  /** The user's statusLine object exactly as it was; null = there was none. */
  original: Json;
  savedAt: string;
}

function readStash(opts: Options): { stash: Stash | null; jsonText: string | null; cmdText: string | null } {
  const jsonText = readText(join(opts.ccxHome, STASH_JSON));
  const cmdText = readText(join(opts.ccxHome, STASH_CMD));
  if (jsonText === null) return { stash: null, jsonText, cmdText };
  try {
    const s = JSON.parse(jsonText) as Stash;
    if (!isObj(s) || typeof s.settingsPath !== "string" || !("original" in s)) throw new Error("bad shape");
    return { stash: s, jsonText, cmdText };
  } catch (e) {
    throw new InstallerError(
      `refusing to continue: ${join(opts.ccxHome, STASH_JSON)} is corrupt (${(e as Error).message}); fix or remove it by hand`,
    );
  }
}

function change(
  path: string,
  before: string | null,
  after: string | null,
  backup: boolean,
  mode = 0o644,
): FileChange | null {
  return before === after ? null : { path, before, after, backup, mode };
}

interface HardenStash {
  version: 1;
  settingsPath: string;
  /** Rules ccx added (rules the user already had are never recorded, so never removed). */
  added: string[];
  /** ccx created `permissions` / `permissions.deny`: uninstall drops them again when empty. */
  createdPermissions: boolean;
  createdDeny: boolean;
}

function readHardenStash(opts: Options): { stash: HardenStash | null; text: string | null } {
  const path = join(opts.ccxHome, HARDEN_STASH);
  const text = readText(path);
  if (text === null) return { stash: null, text };
  try {
    const s = JSON.parse(text) as HardenStash;
    if (!isObj(s) || typeof s.settingsPath !== "string" || !Array.isArray(s.added)) throw new Error("bad shape");
    return { stash: s, text };
  } catch (e) {
    throw new InstallerError(
      `refusing to continue: ${path} is corrupt (${(e as Error).message}); fix or remove it by hand`,
    );
  }
}

function denyList(path: string, settings: Obj): string[] | undefined {
  const perms = settings.permissions;
  if (!isObj(perms) || perms.deny === undefined) return undefined;
  if (!Array.isArray(perms.deny) || !perms.deny.every((r) => typeof r === "string"))
    throw new InstallerError(`refusing to touch ${path}: "permissions.deny" is not an array of strings`);
  return perms.deny as string[];
}

/** True when `text` is an MCP config that holds only the ccx server (i.e. one ccx wrote). */
function isOurMcpConfig(text: string): boolean {
  try {
    const v = JSON.parse(text) as unknown;
    return (
      isObj(v) &&
      Object.keys(v).length === 1 &&
      isObj(v.mcpServers) &&
      Object.keys(v.mcpServers).join() === MCP_SERVER_NAME
    );
  } catch {
    return false;
  }
}

export function planInstall(opts: Options, now = new Date()): Plan {
  const notes: string[] = [];
  const changes: (FileChange | null)[] = [];
  const before = readText(opts.settingsPath);
  const settings = parseSettings(opts.settingsPath, before);
  const next: Obj = structuredClone(settings);

  // Hooks: replace ours in place if already exactly right, otherwise strip ours and append at the end
  // (after every existing entry, so e.g. Orca's hooks keep running first and in order).
  const hooks: Obj = isObj(next.hooks) ? next.hooks : {};
  const wanted = new Set<string>(HOOK_EVENTS.map((s) => s.event));
  for (const [ev, groups] of Object.entries(hooks)) {
    if (
      !wanted.has(ev) &&
      Array.isArray(groups) &&
      groups.some((g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some(isManagedCommand))
    ) {
      const stripped = stripManaged(groups);
      if (stripped.length) hooks[ev] = stripped;
      else delete hooks[ev];
    }
  }
  for (const spec of HOOK_EVENTS) {
    const groups = Array.isArray(hooks[spec.event]) ? (hooks[spec.event] as Json[]) : [];
    const desired = desiredGroup(opts, spec);
    const managedIdx = groups.flatMap((g, i) =>
      isObj(g) && Array.isArray(g.hooks) && g.hooks.some(isManagedCommand) ? [i] : [],
    );
    if (managedIdx.length === 1 && deepEqual(groups[managedIdx[0] ?? -1], desired)) continue;
    hooks[spec.event] = [...stripManaged(groups), desired];
  }
  if (next.hooks !== undefined || Object.keys(hooks).length) next.hooks = hooks;

  // Statusline.
  if (opts.statusline) {
    const cur = next.statusLine;
    const wrapper = statuslineCommand(opts);
    const { stash, jsonText, cmdText } = readStash(opts);
    if (isObj(cur) && isManagedCommand(cur)) {
      if (cur.command !== wrapper) next.statusLine = { ...cur, command: wrapper };
      if (!stash)
        notes.push(
          `statusLine is already the ccx wrapper but ${join(opts.ccxHome, STASH_JSON)} is missing; uninstall will just remove statusLine`,
        );
    } else {
      if (stash && stash.settingsPath !== opts.settingsPath && stash.original !== null)
        throw new InstallerError(
          `statusline already wrapped for ${stash.settingsPath} (stash in ${opts.ccxHome}); uninstall there first or pass --no-statusline`,
        );
      const s: Stash = {
        version: 1,
        settingsPath: opts.settingsPath,
        original: cur === undefined ? null : structuredClone(cur),
        savedAt: now.toISOString(),
      };
      const origCmd = isObj(cur) && typeof cur.command === "string" ? cur.command : null;
      changes.push(change(join(opts.ccxHome, STASH_JSON), jsonText, `${JSON.stringify(s, null, 2)}\n`, false, 0o600));
      changes.push(
        change(join(opts.ccxHome, STASH_CMD), cmdText, origCmd === null ? null : `${origCmd}\n`, false, 0o600),
      );
      next.statusLine = isObj(cur)
        ? { ...cur, type: "command", command: wrapper }
        : { type: "command", command: wrapper };
      if (origCmd === null) notes.push("no existing statusLine: the wrapper relays to the daemon and prints nothing");
    }
  }

  // H6 (opt-in): deny Read/Edit of $CCX_HOME for claude. Best effort; never on by default.
  if (opts.harden) {
    const { stash, text } = readHardenStash(opts);
    if (stash && stash.settingsPath !== opts.settingsPath)
      throw new InstallerError(`--harden rules already recorded for ${stash.settingsPath}; uninstall there first`);
    const deny = denyList(opts.settingsPath, next);
    const perms: Obj = isObj(next.permissions) ? next.permissions : {};
    const list = [...(deny ?? [])];
    const added = new Set(stash?.added ?? []);
    for (const rule of hardenRules(opts.ccxHome)) {
      if (list.includes(rule)) continue;
      list.push(rule);
      added.add(rule);
    }
    next.permissions = { ...perms, deny: list };
    const record: HardenStash = {
      version: 1,
      settingsPath: opts.settingsPath,
      added: [...added],
      createdPermissions: stash?.createdPermissions ?? settings.permissions === undefined,
      createdDeny: stash?.createdDeny ?? deny === undefined,
    };
    changes.push(change(join(opts.ccxHome, HARDEN_STASH), text, `${JSON.stringify(record, null, 2)}\n`, false, 0o600));
  }

  if (opts.mcp) {
    const path = mcpConfigPath(opts.ccxHome);
    changes.push(change(path, readText(path), renderMcpConfig(opts.mcp), false, 0o600));
  }

  const after = deepEqual(next, settings) && before !== null ? before : serialize(next, before);
  // Settings must be written last (stash first) so a crash in between never loses the original statusline.
  changes.push(change(opts.settingsPath, before, after, before !== null));

  if (opts.claudeMdPath) changes.push(planClaudeMd(opts.claudeMdPath, "install"));
  return { changes: changes.filter((c): c is FileChange => c !== null), notes };
}

export function planUninstall(opts: Options): Plan {
  const notes: string[] = [];
  const changes: (FileChange | null)[] = [];
  const before = readText(opts.settingsPath);
  if (before === null) {
    notes.push(`${opts.settingsPath} does not exist; nothing to uninstall there`);
  } else {
    const settings = parseSettings(opts.settingsPath, before);
    const next: Obj = structuredClone(settings);
    if (isObj(next.hooks)) {
      const hooks = next.hooks;
      for (const [ev, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) continue;
        const stripped = stripManaged(groups);
        if (stripped.length === groups.length && deepEqual(stripped, groups)) continue;
        if (stripped.length) hooks[ev] = stripped;
        else delete hooks[ev];
      }
      if (Object.keys(hooks).length === 0 && Object.keys(settings.hooks as Obj).length > 0) delete next.hooks;
    }

    if (opts.statusline) {
      const { stash, jsonText, cmdText } = readStash(opts);
      const cur = next.statusLine;
      const ours = isObj(cur) && isManagedCommand(cur);
      const stashMine = stash && stash.settingsPath === opts.settingsPath;
      if (ours) {
        if (stashMine) {
          if (stash.original === null) delete next.statusLine;
          else next.statusLine = stash.original;
        } else {
          notes.push(
            `no statusline stash for this settings file in ${opts.ccxHome}; removing the ccx statusLine without restoring`,
          );
          delete next.statusLine;
        }
      } else if (stashMine) {
        notes.push(
          "statusLine is no longer the ccx wrapper (changed by hand?); leaving it as is and dropping the stale stash",
        );
      }
      if (stashMine) {
        changes.push(change(join(opts.ccxHome, STASH_JSON), jsonText, null, false));
        changes.push(change(join(opts.ccxHome, STASH_CMD), cmdText, null, false));
      }
    }
    const { stash: harden, text: hardenText } = readHardenStash(opts);
    if (harden && harden.settingsPath === opts.settingsPath) {
      const deny = denyList(opts.settingsPath, next);
      if (deny && isObj(next.permissions)) {
        const kept = deny.filter((r) => !harden.added.includes(r));
        const perms: Obj = { ...next.permissions, deny: kept };
        if (kept.length === 0 && harden.createdDeny) delete perms.deny;
        if (Object.keys(perms).length === 0 && harden.createdPermissions) delete next.permissions;
        else next.permissions = perms;
      }
      changes.push(change(join(opts.ccxHome, HARDEN_STASH), hardenText, null, false));
    }

    const after = deepEqual(next, settings) ? before : serialize(next, before);
    changes.push(change(opts.settingsPath, before, after, true));
  }
  // Without `mcp` (the Outside Sessions switch) the file stays: the daemon passes it to every claude it starts.
  const mcpPath = mcpConfigPath(opts.ccxHome);
  const mcpText = opts.mcp ? readText(mcpPath) : null;
  if (mcpText !== null) {
    if (isOurMcpConfig(mcpText)) changes.push(change(mcpPath, mcpText, null, false));
    else notes.push(`${mcpPath} holds more than the ccx server; leaving it alone`);
  }
  if (opts.claudeMdPath) changes.push(planClaudeMd(opts.claudeMdPath, "uninstall"));
  return { changes: changes.filter((c): c is FileChange => c !== null), notes };
}

function planClaudeMd(path: string, mode: "install" | "uninstall"): FileChange | null {
  const before = readText(path);
  const text = before ?? "";
  const begin = text.indexOf(CLAUDE_MD_BEGIN);
  const end = begin === -1 ? -1 : text.indexOf(CLAUDE_MD_END, begin);
  if (begin !== -1 && end === -1)
    throw new InstallerError(`${path}: found ${CLAUDE_MD_BEGIN} without ${CLAUDE_MD_END}; fix it by hand`);
  const blockEnd = end + CLAUDE_MD_END.length;
  if (mode === "install") {
    if (begin !== -1) {
      return change(path, before, text.slice(0, begin) + CLAUDE_MD_BLOCK + text.slice(blockEnd), true);
    }
    const sep = text === "" ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    return change(path, before, `${text}${sep}${CLAUDE_MD_BLOCK}\n`, before !== null);
  }
  if (begin === -1) return null;
  let head = text.slice(0, begin);
  let tail = text.slice(blockEnd);
  if (tail.startsWith("\n")) tail = tail.slice(1);
  if (tail === "" && head.endsWith("\n\n")) head = head.slice(0, -1); // drop the blank line install added
  const after = head + tail;
  return change(path, before, after === "" ? null : after, true);
}

// ---------------------------------------------------------------------------
// Status

export interface Status {
  settingsPath: string;
  settingsExists: boolean;
  events: { event: string; installed: boolean; current: boolean }[];
  statusline: "wrapped" | "wrapped-no-stash" | "not-wrapped";
  stashFor: string | null;
  claudeMd: "present" | "absent" | null;
  /** `current`/`outdated` compare with Options.mcp; `present` when there is nothing to compare with. */
  mcpConfig: "current" | "outdated" | "present" | "missing";
  /** Every H6 deny rule is in the settings file. */
  hardened: boolean;
}

export function getStatus(opts: Options): Status {
  const text = readText(opts.settingsPath);
  const settings = parseSettings(opts.settingsPath, text);
  const hooks = isObj(settings.hooks) ? settings.hooks : {};
  const events = HOOK_EVENTS.map((spec) => {
    const groups = Array.isArray(hooks[spec.event]) ? (hooks[spec.event] as Json[]) : [];
    const managed = groups.filter((g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some(isManagedCommand));
    return {
      event: spec.event,
      installed: managed.length > 0,
      current:
        managed.length === 1 &&
        (deepEqual(managed[0], desiredGroup(opts, spec)) || deepEqual(managed[0], desiredGroup(opts, spec, false))),
    };
  });
  const { stash } = readStash(opts);
  const sl = settings.statusLine;
  const wrapped = isObj(sl) && isManagedCommand(sl);
  let claudeMd: Status["claudeMd"] = null;
  if (opts.claudeMdPath)
    claudeMd = (readText(opts.claudeMdPath) ?? "").includes(CLAUDE_MD_BEGIN) ? "present" : "absent";
  const mcpText = readText(mcpConfigPath(opts.ccxHome));
  let mcpConfig: Status["mcpConfig"] = "missing";
  if (mcpText !== null)
    mcpConfig = opts.mcp ? (mcpText === renderMcpConfig(opts.mcp) ? "current" : "outdated") : "present";
  const deny = denyList(opts.settingsPath, settings) ?? [];
  return {
    settingsPath: opts.settingsPath,
    settingsExists: text !== null,
    events,
    statusline: wrapped ? (stash?.settingsPath === opts.settingsPath ? "wrapped" : "wrapped-no-stash") : "not-wrapped",
    stashFor: stash?.settingsPath ?? null,
    claudeMd,
    mcpConfig,
    hardened: hardenRules(opts.ccxHome).every((r) => deny.includes(r)),
  };
}

// ---------------------------------------------------------------------------
// Apply

function timestamp(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.(\d+)Z$/, "$1Z");
}

/** Follow a symlink (e.g. dotfiles-managed settings.json) so we replace the target, not the link. */
function writeTarget(path: string): string {
  try {
    if (lstatSync(path).isSymbolicLink()) return realpathSync(path);
  } catch {}
  return path;
}

function atomicWrite(path: string, content: string, mode: number): void {
  const target = writeTarget(path);
  // Private files (the $CCX_HOME stash, 0600) get a private parent if we have to create it:
  // $CCX_HOME also holds the daemon's bearer token.
  mkdirSync(dirname(target), { recursive: true, mode: (mode & 0o077) === 0 ? 0o700 : 0o755 });
  let fileMode = mode;
  try {
    fileMode = statSync(target).mode & 0o777;
  } catch {}
  const tmp = join(
    dirname(target),
    `.${basename(target)}.ccx-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const fd = openSync(tmp, "wx", fileMode);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, fileMode);
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

function backupFile(path: string, now: Date): string {
  const target = writeTarget(path);
  const base = `${target}.ccx-backup-${timestamp(now)}`;
  for (let i = 0; ; i++) {
    const dest = i === 0 ? base : `${base}-${i}`;
    try {
      copyFileSync(target, dest, fsConstants.COPYFILE_EXCL);
      chmodSync(dest, statSync(target).mode & 0o777);
      return dest;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

export interface ApplyResult {
  written: string[];
  removed: string[];
  backups: string[];
}

export function applyPlan(plan: Plan, now = new Date()): ApplyResult {
  // Refuse if anything changed on disk since planning (e.g. Claude Code rewrote settings.json).
  for (const c of plan.changes) {
    if (readText(c.path) !== c.before) throw new InstallerError(`${c.path} changed since the plan was made; re-run`);
  }
  const res: ApplyResult = { written: [], removed: [], backups: [] };
  for (const c of plan.changes) {
    if (c.backup && c.before !== null) res.backups.push(backupFile(c.path, now));
    if (c.after === null) {
      try {
        unlinkSync(c.path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      res.removed.push(c.path);
    } else {
      atomicWrite(c.path, c.after, c.mode);
      res.written.push(c.path);
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Unified diff (small LCS; settings files are a few hundred lines at most)

export function unifiedDiff(
  aText: string | null,
  bText: string | null,
  aName: string,
  bName: string,
  context = 3,
): string {
  if (aText === bText) return "";
  const split = (t: string | null) => (t === null || t === "" ? [] : t.replace(/\n$/, "").split("\n"));
  const a = split(aText);
  const b = split(bText);
  const n = a.length;
  const m = b.length;
  // lcs[i * (m + 1) + j] = length of the longest common subsequence of a[i..] and b[j..].
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  const L = (i: number, j: number) => lcs[i * w + j] ?? 0;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j] ? L(i + 1, j + 1) + 1 : Math.max(L(i + 1, j), L(i, j + 1));
  type Op = { t: " " | "-" | "+"; s: string; ai: number; bi: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ t: " ", s: a[i] ?? "", ai: i++, bi: j++ });
    else if (j < m && (i >= n || L(i, j + 1) >= L(i + 1, j))) ops.push({ t: "+", s: b[j] ?? "", ai: i, bi: j++ });
    else ops.push({ t: "-", s: a[i] ?? "", ai: i++, bi: j });
  }
  const out = [`--- ${aText === null ? "/dev/null" : aName}`, `+++ ${bText === null ? "/dev/null" : bName}`];
  const same = (x: number) => ops[x]?.t === " ";
  let k = 0;
  while (k < ops.length) {
    if (same(k)) {
      k++;
      continue;
    }
    const start = Math.max(0, k - context);
    let end = k;
    // extend the hunk while changes are within 2*context of each other
    while (end < ops.length) {
      if (!same(end)) {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && same(end + run)) run++;
      if (end + run >= ops.length || run > 2 * context) {
        end = Math.min(ops.length, end + context);
        break;
      }
      end += run;
    }
    const hunk = ops.slice(start, end);
    const first = hunk[0];
    if (!first) break;
    const aLen = hunk.filter((o) => o.t !== "+").length;
    const bLen = hunk.filter((o) => o.t !== "-").length;
    out.push(`@@ -${aLen ? first.ai + 1 : first.ai},${aLen} +${bLen ? first.bi + 1 : first.bi},${bLen} @@`);
    for (const o of hunk) out.push(o.t + o.s);
    k = end;
  }
  return `${out.join("\n")}\n`;
}

export function renderPlan(plan: Plan): string {
  return plan.changes
    .map((c) => {
      if (c.after === null) return `--- ${c.path}\n+++ /dev/null\n(delete)\n`;
      return unifiedDiff(c.before, c.after, `a${c.path}`, `b${c.path}`);
    })
    .join("");
}

export { ensureHookScripts, HOOK_SCRIPTS, isCompiledBinary } from "./scripts";
