import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Environment hygiene for the dedicated tmux server and the claude processes it runs (ADR 0001 D27, D34;
 * DECISIONS-2026-12-13 "Backend env").
 *
 * Only what the M0 evidence shows is harmful is removed:
 * - `CLAUDECODE` and the per-process `CLAUDE_CODE_*` markers a running Claude Code sets for its children
 *   (session id, child-session flag, entrypoint, exec path, IPC socket/token, …). Inherited by a daemon
 *   started from a claude shell, they make the child record `derived-from via:"subprocess"` against the outer
 *   session (resume-fork §4.8) or point it at the outer session's IPC. The list is explicit (SESSION_MARKERS).
 * - `ORCA_*`: an active Orca would race ccx for permission decisions (first answer wins).
 * - `TMUX` / `TMUX_PANE`: a tmux client started from inside another tmux must not believe it is nested.
 *
 * Everything else is kept, in particular every provider / backend setting: `CLAUDE_CODE_USE_BEDROCK`,
 * `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_SKIP_*_AUTH`, `CLAUDE_CODE_OAUTH_TOKEN`,
 * `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `CLAUDE_CODE_DISABLE_*`, `ANTHROPIC_*`, `AWS_*`, `CLOUD_ML_REGION`,
 * `CLAUDE_CONFIG_DIR`, … Users on Bedrock / Vertex / GLM / API-key backends configure claude this way.
 */

/**
 * Per-process markers a running Claude Code exports to its child processes (observed in a Claude Code
 * 2.x child env, 2026-12-13). None of them configures a backend; all of them describe the *parent* session.
 */
export const SESSION_MARKERS: readonly string[] = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
];

/**
 * The same of a running Codex: a daemon started from its shell would pass them on to every Codex thread. CODEX_HOME,
 * the keys and what else the user sets for Codex stay. Only Codex launches unset them.
 */
export const CODEX_MARKERS: readonly string[] = [
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_TOOL_CALL_ID",
  "CODEX_CI",
  "CODEX_VERSION",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_PERMISSION_PROFILE",
  "CODEX_NETWORK_PROXY_ACTIVE",
  "CODEX_EXEC_SERVER_URL",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_MANAGED_PACKAGE_ROOT",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_MANAGED_BY_BUN",
  "CODEX_MANAGED_BY_PNPM",
];

/**
 * Colour env for claude inside tmux. Claude Code caps itself to 256 colours when it sees $TMUX, even with
 * COLORTERM=truecolor (its orange then renders salmon, greys shift); CLAUDE_CODE_TMUX_TRUECOLOR=1 lifts the cap.
 * Set in every launch command, every terminal-thread shell, and the ccx tmux server's global environment.
 */
export const TRUECOLOR_ENV: Readonly<Record<string, string>> = {
  COLORTERM: "truecolor",
  CLAUDE_CODE_TMUX_TRUECOLOR: "1",
};

/**
 * launchd starts the daemon with no LANG / LC_*, and the tmux server and everything in it inherit that. In the
 * "C" locale macOS tools take bytes as MacRoman: `pbcopy` (Claude Code's copy, a shell's `| pbcopy`) turns "có"
 * into "c√≥". When nothing sets a locale, LANG gets a UTF-8 one, as Terminal.app does: the Mac's own region when
 * the system has a UTF-8 locale for it, otherwise en_US.UTF-8. A locale the user chose (any LC_ALL, LC_CTYPE or
 * LANG) is left alone.
 */
export function utf8LocaleEnv(
  source: Readonly<Record<string, string | undefined>>,
  opts: { appleLocale?: string | undefined; hasLocale?: (name: string) => boolean } = {},
): Record<string, string> {
  if (source.LC_ALL || source.LC_CTYPE || source.LANG) return {};
  const hasLocale = opts.hasLocale ?? ((name: string) => existsSync(join("/usr/share/locale", name)));
  // "de_DE@calendar=…" → "de_DE"; "zh-Hans_CN" → "zh_CN" (the script is not part of a POSIX locale name).
  const region = ("appleLocale" in opts ? opts.appleLocale : macRegion())
    ?.split("@")[0]
    ?.trim()
    .replace(/^([A-Za-z]{2,3})-[A-Za-z]{4}(?=_|$)/, "$1");
  const candidates = [
    ...(region && /^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?$/.test(region) ? [`${region}.UTF-8`] : []),
    "en_US.UTF-8",
  ];
  return { LANG: candidates.find(hasLocale) ?? "en_US.UTF-8" };
}

let cachedRegion: string | undefined | null = null;

/** The Mac's region setting (`en_VN`, `vi_VN`, `de_DE@calendar=…`), read once; undefined off macOS. */
function macRegion(): string | undefined {
  if (cachedRegion !== null) return cachedRegion;
  cachedRegion = undefined;
  if (process.platform === "darwin") {
    try {
      // Synchronous at daemon start: a hung cfprefsd must not hold it up.
      const r = Bun.spawnSync(["/usr/bin/defaults", "read", "-g", "AppleLocale"], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: 1000,
      });
      if (r.exitCode === 0) cachedRegion = r.stdout.toString().trim() || undefined;
    } catch {
      // no region: en_US.UTF-8
    }
  }
  return cachedRegion;
}

/**
 * Per-window ccx variables: they describe one thread's window (its id, its claude shim, the session to resume).
 * A daemon started from a ccx terminal tab inherits them, and a tmux server started by such a daemon would hand
 * them to every window, e.g. a stale CCX_REAL_CLAUDE pointing at the shim, which made the shim exec itself.
 * Every window that needs them gets them in its own launch command.
 */
export const CCX_WINDOW_VARS: readonly string[] = [
  "CCX_THREAD_ID",
  "CCX_TERMINAL",
  "CCX_SHIM_DIR",
  "CCX_SHIM_PID",
  "CCX_SHIM_DEPTH",
  "CCX_REAL_CLAUDE",
  "CCX_SETTINGS",
  "CCX_MCP_CONFIG",
  "CCX_RESUME_SESSION",
  "CCX_USER_ZDOTDIR",
  "CCX_LAUNCH_HOOKS",
];

const MARKER_SET: ReadonlySet<string> = new Set([...SESSION_MARKERS, ...CCX_WINDOW_VARS]);

/**
 * true for variables a ccx-launched claude must never inherit (D27, D34): parent-session markers, ORCA_*, and
 * per-window ccx variables (CCX_WINDOW_VARS). Backend settings are kept.
 */
export function isScrubbedClaudeVar(name: string): boolean {
  return MARKER_SET.has(name) || name.startsWith("ORCA_");
}

/**
 * Names that `env -u` removes in the launch command: always CLAUDECODE, plus any matching var in `source`, and those of
 * `also` that it has.
 */
export function scrubbedNames(
  source: Readonly<Record<string, string | undefined>> = process.env,
  also: readonly string[] = [],
): string[] {
  const names = new Set<string>(["CLAUDECODE"]);
  for (const name of Object.keys(source)) {
    if ((isScrubbedClaudeVar(name) || also.includes(name)) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
  }
  return [...names].sort();
}

/**
 * Environment for every tmux client process the daemon spawns. The first one starts the server, which then
 * hands this environment to every window (D27: the server env has the session markers and ORCA_* removed).
 */
export function tmuxClientEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || isScrubbedClaudeVar(key) || key === "TMUX" || key === "TMUX_PANE") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}
