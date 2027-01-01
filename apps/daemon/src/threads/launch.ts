/**
 * How a thread's claude process is started (SPEC §2, §4.1; ADR 0001 D1, D3, D4, D27, D33; ADR 0002 C28, S12).
 *
 * The pane command is `exec env -u CLAUDECODE -u <session markers> -u ORCA_… CCX_THREAD_ID=… CCX_DAEMON_URL=…
 * CCX_HOME=… claude …` (the adapter execs argv through its /bin/sh prelude). Putting the env in the command
 * itself is what survives `respawn-pane` (D27, tmux-io §3.1); `-e` alone does not. The token is never in argv
 * or env (S12): hooks and the MCP server read `$CCX_HOME/token`.
 *
 * C28 / Q9 / Q12: never `--permission-mode`, `--allowedTools`, nor anything that answers the trust dialog.
 * `--dangerously-skip-permissions` only when the user turned it on for this Mac (threads/claude-settings.ts).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClaudeLaunchSettings, LAUNCH_HOOKS_ENV, type Thread } from "@ccx/protocol";
import { type CodexMcpServer, codexLaunch } from "../codex/launch";
import { CcxError } from "../errors";
import type { EventBus, LaunchMode, LaunchSpec, Store } from "../interfaces";
import { singleLine } from "../text";
import { CODEX_MARKERS, scrubbedNames, TRUECOLOR_ENV } from "../tmux/env";
import { promptText, sanitizePaste } from "../tmux/text";
import type { TerminalPaths } from "./terminal";

export { TRUECOLOR_ENV } from "../tmux/env";

export interface LaunchContext {
  /** Config.claudeBin (CCX_CLAUDE_BIN). */
  claudeBin: string;
  /** Config.codexBin (CCX_CODEX_BIN), for threads of Codex. Default `codex`. */
  codexBin?: string;
  /** Config.daemonUrl, exported as CCX_DAEMON_URL for hooks and the MCP server. */
  daemonUrl: string;
  /** Config.home, exported as CCX_HOME so hooks can read the token file. */
  home: string;
  /**
   * D33: value of `--mcp-config` registering the ccx stdio MCP server for this claude: a file path or inline
   * JSON, produced by the MCP track's generator (packages/mcp). Omitted → no flag.
   */
  mcpConfig?: string;
  /**
   * `--settings` file with ccx's hooks (`$CCX_HOME/launch-settings.json`, install/installer.ts
   * ensureLaunchSettings). When set, the env also gets LAUNCH_HOOKS_ENV=1 so a globally installed copy of the
   * hooks stands down in this process (docs/architecture/daemon.md "Hooks for managed threads").
   */
  settingsPath?: string;
  /**
   * Environment whose parent-session markers (tmux/env.ts SESSION_MARKERS) and ORCA_* names are unset in the
   * launch command (D27). Default process.env. CLAUDECODE is always unset; backend settings are kept.
   */
  scrubEnv?: Readonly<Record<string, string | undefined>>;
  /** `env` binary used for the wrapper. Default /usr/bin/env. */
  envBin?: string;
  /** What the user lets Claude do without asking. Omitted → it asks. */
  permissions?: ClaudeLaunchSettings;
  /** `terminal` threads: the claude shim and shell wrapper files (threads/terminal.ts ensureTerminalFiles). */
  terminal?: TerminalPaths;
  /** `terminal` threads: the login shell. Default $SHELL, else /bin/zsh. */
  shell?: string;
  /** `terminal` threads: PATH after the shim directory. Default the daemon's PATH. */
  basePath?: string;
}

export interface LaunchOptions {
  /** Q10 / D26: the initial prompt is a slash command / bash line on purpose. */
  asCommand?: boolean;
  /**
   * Session name (`--name=<name>`, VERIFIED 2.1.347: writes the session's custom-title, also on `--resume`):
   * threads/session-title.ts. One line, control characters dropped.
   */
  name?: string;
}

/** Env every daemon-launched claude gets (SPEC §2). The token itself is never put in the env. */
export function launchEnv(ctx: LaunchContext, threadId: string): Record<string, string> {
  const env: Record<string, string> = {
    CCX_THREAD_ID: threadId,
    CCX_DAEMON_URL: ctx.daemonUrl,
    CCX_HOME: ctx.home,
    ...TRUECOLOR_ENV,
  };
  if (ctx.settingsPath) env[LAUNCH_HOOKS_ENV] = "1";
  return env;
}

/**
 * Largest initial prompt passed on the claude command line. tmux sends the whole command to its
 * server in one message (16 KiB on 3.x), so buildLaunch passes a longer one through a file.
 */
export const MAX_LAUNCH_PROMPT_BYTES = 8 * 1024;
/** Largest initial prompt at all: from the file it still becomes claude's argument (ARG_MAX, 1 MiB on macOS). */
export const MAX_FILE_PROMPT_BYTES = 256 * 1024;

/**
 * Runs the command after "$1" with the content of the file "$1" as its last argument, and deletes the file before
 * that command starts. The "." keeps trailing newlines. Without the file the command starts without a prompt.
 */
const READ_PROMPT =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion, not a JS template.
  'f=$1; shift; p=$(cat -- "$f" && printf .); s=$?; rm -f -- "$f"; [ "$s" = 0 ] && exec "$@" "${p%.}"; exec "$@"';

/** The user's setting only, never a client's or Claude's wish. */
export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";
/** Only on offer (⇧Tab): Claude starts as usual. */
export const OFFER_BYPASS_FLAG = "--allow-dangerously-skip-permissions";
export const SKIP_LAST_CHECKS_ENV = "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS";

/** Flags ccx must never pass by itself (ADR 0002 C28, Q9). */
export const FORBIDDEN_CLAUDE_FLAGS = [SKIP_PERMISSIONS_FLAG, OFFER_BYPASS_FLAG, "--permission-mode", "--allowedTools"];

/** Session ids passed to `--resume` / `--session-id`: Claude Code UUIDs (or test ids), never an option. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function checkSessionId(id: string): string {
  if (!SESSION_ID.test(id)) throw new CcxError("bad_request", `invalid session id "${id}"`);
  return id;
}

/**
 * argv for the real claude TUI (SPEC §4.1). An initial `prompt` is passed as claude's positional argument, so
 * the TUI submits it itself once ready: no keystrokes go into a starting TUI that may show the trust dialog
 * (Q12). Q10: a leading `/` gets a space unless `asCommand`; a leading `!` needs `asCommand`. A prompt starting
 * with "-" is preceded by "--". Control and bidi characters are dropped (C22).
 * D4: an app/MCP fork passes `--session-id <newSessionId>` (Thread.pendingSessionId).
 * `name`: `--name=<name>` (one argv word, so a name starting with "-" is never read as a flag).
 */
export function launchArgs(
  claudeBin: string,
  mode: LaunchMode,
  rawPrompt?: string,
  opts: LaunchOptions & {
    mcpConfig?: string;
    settingsPath?: string;
    skipPermissions?: boolean;
    offerBypass?: boolean;
    /** Takes a prompt too long for the command line; the caller passes it in another way. */
    longPrompt?: (prompt: string) => void;
  } = {},
): string[] {
  const argv = [claudeBin];
  if (opts.skipPermissions) argv.push(SKIP_PERMISSIONS_FLAG);
  else if (opts.offerBypass) argv.push(OFFER_BYPASS_FLAG);
  if (opts.mcpConfig) argv.push("--mcp-config", opts.mcpConfig);
  if (opts.settingsPath) argv.push("--settings", opts.settingsPath);
  if (mode.kind === "new" && mode.newSessionId !== undefined) {
    argv.push("--session-id", checkSessionId(mode.newSessionId));
  }
  if (mode.kind === "resume") argv.push("--resume", checkSessionId(mode.sessionId));
  if (mode.kind === "fork") {
    argv.push("--resume", checkSessionId(mode.sessionId), "--fork-session");
    if (mode.newSessionId !== undefined) argv.push("--session-id", checkSessionId(mode.newSessionId));
  }
  const name = opts.name === undefined ? "" : singleLine(sanitizePaste(opts.name)).slice(0, 200);
  if (name) argv.push(`--name=${name}`);
  if (rawPrompt !== undefined && sanitizePaste(rawPrompt).trim() !== "") {
    const prompt = promptText(rawPrompt, { asCommand: opts.asCommand === true });
    const bytes = Buffer.byteLength(prompt);
    const limit = opts.longPrompt ? MAX_FILE_PROMPT_BYTES : MAX_LAUNCH_PROMPT_BYTES;
    if (bytes > limit) throw new CcxError("bad_request", `initial prompt exceeds ${limit} bytes`);
    if (prompt.startsWith("-")) argv.push("--");
    if (bytes > MAX_LAUNCH_PROMPT_BYTES) opts.longPrompt?.(prompt);
    else argv.push(prompt);
  }
  return argv;
}

/**
 * D27 wrapper: `env -u <scrubbed>… CCX_THREAD_ID=… CCX_DAEMON_URL=… CCX_HOME=… <claude argv>`. The adapter
 * execs it, so the pane process is `env`, then claude itself (same pid).
 */
export function wrapLaunchCommand(
  ctx: LaunchContext,
  env: Record<string, string>,
  claudeArgv: string[],
  /** Names to unset beside Claude Code's markers. */
  also: readonly string[] = [],
): string[] {
  // env(1) would read a first word containing "=" as one more assignment.
  if (claudeArgv[0]?.includes("=")) throw new CcxError("bad_request", "claude binary path must not contain '='");
  const unset = scrubbedNames(ctx.scrubEnv ?? process.env, also).flatMap((name) => ["-u", name]);
  const assign = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  return [ctx.envBin ?? "/usr/bin/env", ...unset, ...assign, ...claudeArgv];
}

/**
 * Inert command for a window recreated by the legacy recovery path (no LaunchContext): prints a note and
 * sleeps. Superseded by the lazy placeholder (tmux/lazy.ts, D29) once recovery gets a LaunchContext.
 * The thread id is passed as "$1", never spliced into the script.
 */
export function dormantCommand(threadId: string): string[] {
  return [
    "/bin/sh",
    "-c",
    'printf "ccx: thread %s is dormant; claude starts when it is opened (ccx thread open %s)\\n" "$1" "$1"; exec sleep 2147483647',
    "ccx-dormant",
    threadId,
  ];
}

/** pane_current_command of a legacy dormant window. Informational only: placeholders are recognised by the `ccx-dormant` marker (TmuxWindowInfo.legacyDormant), never by this name. */
export const DORMANT_PROCESS = "sleep";

/** Directory a thread's claude runs in: its cwd (ADR 0003), else its worktree (rows from older daemons). */
export function threadCwd(thread: Pick<Thread, "id" | "cwd" | "worktreePath">): string {
  const cwd = thread.cwd || thread.worktreePath;
  if (!cwd) throw new CcxError("conflict", `thread ${thread.id} has no working directory`);
  return cwd;
}

/**
 * Window spec for a thread's claude process: in the thread's own worktree (D1), or at the workspace root for a
 * workspace project (ADR 0003).
 */
export function buildLaunch(
  ctx: LaunchContext,
  thread: Pick<Thread, "id" | "cwd" | "worktreePath" | "agent">,
  mode: LaunchMode,
  prompt?: string,
  opts: LaunchOptions = {},
): LaunchSpec {
  if (thread.agent === "codex") return buildCodexLaunch(ctx, thread, mode, prompt, opts);
  const cwd = threadCwd(thread);
  const env = launchEnv(ctx, thread.id);
  const skipPermissions = ctx.permissions?.skipPermissions === true;
  const offerBypass = ctx.permissions?.offerBypass === true;
  if ((skipPermissions || offerBypass) && ctx.permissions?.skipLastChecks) env[SKIP_LAST_CHECKS_ENV] = "1";
  let long: string | undefined;
  const claude = launchArgs(ctx.claudeBin, mode, prompt, {
    ...opts,
    skipPermissions,
    offerBypass,
    ...(ctx.mcpConfig ? { mcpConfig: ctx.mcpConfig } : {}),
    ...(ctx.settingsPath ? { settingsPath: ctx.settingsPath } : {}),
    longPrompt: (text) => {
      long = text;
    },
  });
  return withPrompt(ctx, thread.id, { cwd, env, cmd: wrapLaunchCommand(ctx, env, claude) }, long);
}

/** The launch with `long` as its last argument, read from a file when the window starts. */
function withPrompt(ctx: LaunchContext, threadId: string, spec: LaunchSpec, long: string | undefined): LaunchSpec {
  if (long === undefined) return spec;
  const dir = join(ctx.home, "prompts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const promptFile = join(dir, `${threadId}-${randomUUID()}`);
  writeFileSync(promptFile, long, { mode: 0o600, flag: "wx" });
  return { ...spec, cmd: ["/bin/sh", "-c", READ_PROMPT, "ccx-prompt", promptFile, ...spec.cmd], promptFile };
}

/** A thread of Codex (codex/launch.ts). Nothing the user allows Claude to do without asking applies to it. */
function buildCodexLaunch(
  ctx: LaunchContext,
  thread: Pick<Thread, "id" | "cwd" | "worktreePath">,
  mode: LaunchMode,
  rawPrompt: string | undefined,
  opts: LaunchOptions,
): LaunchSpec {
  const cwd = threadCwd(thread);
  const env = launchEnv({ ...ctx, settingsPath: undefined }, thread.id);
  const mcp = codexMcpServer(ctx.mcpConfig);
  const { argv, prompt } = codexLaunch({
    codexBin: ctx.codexBin ?? "codex",
    ccxHome: ctx.home,
    threadId: thread.id,
    cwd,
    mode,
    ...(rawPrompt !== undefined ? { prompt: rawPrompt } : {}),
    asCommand: opts.asCommand === true,
    ...(mcp ? { mcp } : {}),
    mcpEnv: { CCX_THREAD_ID: thread.id, CCX_DAEMON_URL: ctx.daemonUrl, CCX_HOME: ctx.home },
  });
  const bytes = Buffer.byteLength(prompt ?? "");
  if (bytes > MAX_FILE_PROMPT_BYTES) {
    throw new CcxError("bad_request", `initial prompt exceeds ${MAX_FILE_PROMPT_BYTES} bytes`);
  }
  const long = bytes > MAX_LAUNCH_PROMPT_BYTES ? prompt : undefined;
  if (prompt !== undefined && long === undefined) argv.push(prompt);
  return withPrompt(ctx, thread.id, { cwd, env, cmd: wrapLaunchCommand(ctx, env, argv, CODEX_MARKERS) }, long);
}

/** The ccx MCP server as `--mcp-config` names it to Claude Code; undefined when that file is not there. */
function codexMcpServer(mcpConfig: string | undefined): CodexMcpServer | undefined {
  if (!mcpConfig) return undefined;
  try {
    return JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers.ccx as CodexMcpServer;
  } catch {
    return undefined;
  }
}

/** A launch that did not happen leaves no prompt file behind. */
export function dropPromptFile(spec: LaunchSpec | undefined): void {
  if (spec?.promptFile) rmSync(spec.promptFile, { force: true });
}

/**
 * The session a fork re-runs from: recorded at fork time (forkedFromSessionId), else its own session's recorded
 * parent, else (rows from before that field) the active session of the thread it was forked from. Never the
 * thread it is nested under now: a moved fork must not start from an unrelated conversation.
 */
export function forkSourceSession(
  store: Pick<Store, "getSession" | "getThread">,
  thread: Pick<Thread, "forkedFromSessionId" | "forkedFromThreadId">,
  ownSessionId: string | undefined,
): string | undefined {
  if (thread.forkedFromSessionId) return thread.forkedFromSessionId;
  const own = ownSessionId ? store.getSession(ownSessionId) : undefined;
  if (own?.parentSessionId) return own.parentSessionId;
  return thread.forkedFromThreadId ? store.getThread(thread.forkedFromThreadId)?.activeSessionId : undefined;
}

/**
 * What a (re)start of a Codex thread runs. A fork gets its id from Codex, so one that has none yet is made again; not one
 * that was handed over since, whose fork source is of the other agent. A conversation that had messages is always asked
 * for, also when ccx's copy of it is gone: Codex has its own.
 */
export async function codexLaunchMode(
  thread: Pick<Thread, "activeSessionId" | "resumable" | "forkedFromSessionId" | "handoff">,
  exists: (sessionId: string) => Promise<boolean>,
): Promise<LaunchMode> {
  const { activeSessionId: own, forkedFromSessionId: source } = thread;
  if (own) {
    const said = thread.resumable || (await exists(own).catch(() => true));
    return said ? { kind: "resume", sessionId: own } : { kind: "new" };
  }
  return source && !thread.handoff ? { kind: "fork", sessionId: source } : { kind: "new" };
}

export const HISTORY_REMOVED_NOTE = "Claude Code no longer has this conversation's history; it starts over";

/**
 * The thread's conversation had messages but its transcript is gone (Claude Code deletes old ones): it starts a new
 * conversation. It is no longer offered as resumable, and its note says why.
 */
export function historyRemoved(
  deps: { store: Pick<Store, "clearSessionHasMessages" | "updateThread">; bus: Pick<EventBus, "publish"> },
  thread: Pick<Thread, "id" | "activeSessionId" | "resumable">,
): void {
  if (!thread.resumable || !thread.activeSessionId) return;
  deps.store.clearSessionHasMessages(thread.activeSessionId);
  const updated = deps.store.updateThread(thread.id, { statusNote: HISTORY_REMOVED_NOTE });
  deps.bus.publish("thread.updated", { thread: updated }, thread.id);
}
