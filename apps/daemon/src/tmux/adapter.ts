/**
 * TmuxAdapter over the tmux CLI (SPEC §4.1). Every call is an argv array passed to Bun.spawn; user
 * text only ever reaches tmux through stdin (load-buffer), never through argv parsing or a shell.
 */
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { folderGate } from "../access";
import { HELPER_FAILED } from "../access/helper";
import { CcxError } from "../errors";
import {
  type CaptureOptions,
  type CcxWindowKind,
  DEFAULT_TMUX_SOCKET,
  type Env,
  TMUX_PLACEHOLDER_WINDOW,
  TMUX_VIEW_SESSION_PREFIX,
  type TmuxAdapter,
  type TmuxOptions,
  type TmuxWindowInfo,
} from "../interfaces";
import { stripControl } from "../text";
import { tmuxClientEnv, utf8LocaleEnv } from "./env";
import { type ExecResult, exec } from "./exec";

export interface CreateTmuxOptions extends TmuxOptions {
  /**
   * Pause between the bracketed paste and the submitting Enter. Claude Code's TUI can swallow an
   * Enter that arrives in the same read as the paste (M0 drivers use ~300 ms). Default 300.
   */
  submitDelayMs?: number;
  /** Starts the server through this helper (access/helper.ts). */
  helper?: string;
  /**
   * Environment the tmux clients (and therefore a server they start) inherit, before scrubbing
   * CLAUDECODE, the parent-session markers of tmux/env.ts, ORCA_* and TMUX (D27; backend settings are kept).
   * Default process.env.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /** Tests: the locale variables to add (default: `utf8LocaleEnv(env)`). */
  localeEnv?: Record<string, string>;
}

/** Window user option marking a lazy placeholder that still waits for its release (D29); value = channel suffix. */
export const LAZY_OPTION = "@ccx_lazy";
/**
 * Window option set while the thread's session is open in a terminal outside ccx (Thread.openElsewhere): its lazy
 * placeholder is not released (by tab switches, attaches or opens) until the user takes over.
 */
export const HOLD_OPTION = "@ccx_hold";

/**
 * Window user option marking a window ccx created: `thread` (claude), `lane` (ADR 0003 shell) or `aux` (a thread's
 * child terminal). Windows without
 * it (a shell the user opened inside session `ccx`) are never matched, reported, respawned or killed.
 */
export const KIND_OPTION = "@ccx_kind";

/** Unmarked windows with this name shape were made by daemons before KIND_OPTION existed (thread ids). */
const LEGACY_THREAD_WINDOW = /^thr_[A-Za-z0-9]+$/;

/**
 * Windows a thread may be matched to: ccx thread windows only. A user's shell window in session `ccx`
 * (`managed: false`), lane shells (ADR 0003) and child terminals (`aux`) are never matched, reported, respawned or killed by thread code.
 */
export function isThreadWindow(win: TmuxWindowInfo): boolean {
  return win.managed !== false && win.ccxKind !== "lane" && win.ccxKind !== "aux";
}

/** TmuxWindowInfo plus what this implementation knows beyond the interface. */
export interface CcxTmuxWindowInfo extends TmuxWindowInfo {
  /** true while the window runs a lazy placeholder that has not been released (D29). */
  lazy: boolean;
  managed: boolean;
}

/** Thread ids (`thr_<ulid>`) and similar: no `:`/`.`/whitespace, not all digits (tmux would read an index). */
const WINDOW_NAME = /^(?=.*[A-Za-z_-])[A-Za-z0-9_-]{1,64}$/;
/** tmux key names with optional C-/M-/S- modifiers ("Enter", "C-c", "Escape", "BSpace", "F5"). */
const KEY_NAME = /^(?:[CMS]-){0,3}[A-Za-z0-9]{1,12}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Inert process a new window runs while its options are applied, before respawn swaps in `cmd`. The swap uses
 * respawn-pane, never respawn-window: respawn-window also selects the window, which fires
 * session-window-changed and would release a lazy placeholder (D29.5).
 */
const HOLD_CMD = ["sleep", "2147483647"];
/** Argument `$0` of threads/launch.ts dormantCommand: what marks a legacy dormant placeholder. */
export const DORMANT_MARKER = "ccx-dormant";
/** What a legacy dormant placeholder runs (`exec sleep …`): pane_current_command while it waits. */
const DORMANT_PROCESS = "sleep";
/** Window name last: it is the only free-form field (a user may rename a window). */
const LIST_FORMAT = [
  "#{window_index}",
  "#{pane_dead}",
  "#{pane_pid}",
  "#{pane_current_command}",
  "#{window_id}",
  "#{pane_id}",
  "#{pane_dead_status}",
  "#{pane_dead_signal}",
  `#{${LAZY_OPTION}}`,
  `#{${KIND_OPTION}}`,
  // Legacy dormant placeholder (threads/launch.ts dormantCommand), 1 or 0, never free text: the start command must
  // END with the exact placeholder arguments of this window (`… ccx-dormant. <window name>.`, commandArgv's form).
  // A marker anywhere in the command is not enough: claude's argv carries the user's first prompt.
  `#{m:* ${DORMANT_MARKER}. #{window_name}.,#{pane_start_command}}`,
  "#{window_name}",
].join("\t");

/** tmux socket names: what `tmux -L` accepts without path tricks. */
const SOCKET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Socket for `tmux -L`: opts.socket, else DEFAULT_TMUX_SOCKET ("ccx"). The user's default server is never
 * used (DECISIONS-2026-12-13, Q11).
 */
export function resolveSocket(socket: string | undefined): string {
  const name = socket || DEFAULT_TMUX_SOCKET;
  if (!SOCKET_NAME.test(name) || name.startsWith(".")) {
    throw new CcxError("bad_request", `invalid tmux socket name "${name}"`);
  }
  return name;
}

/** One moment of a tmux server (CliTmux.overview). */
export interface TmuxOverview {
  /** The server's process. */
  pid: number;
  socketPath: string;
  /** Panes with a running process on the whole server, view sessions not double-counted. */
  livePanes: number;
  /** A window holds several panes (split by hand): which one is active can change without a trace elsewhere. */
  split: boolean;
  /** As listWindows(). */
  windows: CcxTmuxWindowInfo[];
}

/** One line of `list-windows -F LIST_FORMAT`; undefined for the session's own placeholder window. */
function parseWindow(line: string): CcxTmuxWindowInfo | undefined {
  if (!line) return undefined;
  const [index, dead, pid, command, windowId, paneId, deadStatus, deadSignal, lazy, kind, dormant, ...rest] =
    line.split("\t");
  const name = rest.join("\t");
  if (name === TMUX_PLACEHOLDER_WINDOW) return undefined;
  const panePid = Number(pid);
  const status = Number(deadStatus);
  const paneDead = dead === "1";
  const ccxKind: CcxWindowKind | undefined =
    kind === "thread" || kind === "lane" || kind === "aux"
      ? kind
      : !kind && LEGACY_THREAD_WINDOW.test(name)
        ? "thread"
        : undefined;
  return {
    name,
    index: Number(index),
    paneDead,
    lazy: Boolean(lazy) && !paneDead,
    // …and the inert process must be what runs now (the placeholder execs `sleep`): a pane running anything
    // else is never replaced as a placeholder.
    ...(dormant === "1" && !paneDead && command === DORMANT_PROCESS ? { legacyDormant: true } : {}),
    managed: ccxKind !== undefined,
    ...(ccxKind ? { ccxKind } : {}),
    ...(pid && Number.isInteger(panePid) && panePid > 0 ? { panePid } : {}),
    ...(command ? { currentCommand: command } : {}),
    ...(windowId ? { windowId } : {}),
    ...(paneId ? { paneId } : {}),
    ...(paneDead && deadStatus !== "" && Number.isInteger(status) ? { paneDeadStatus: status } : {}),
    ...(paneDead && deadSignal && /^[a-z0-9]{1,16}$/i.test(deadSignal)
      ? { paneDeadSignal: deadSignal.toLowerCase() }
      : {}),
  };
}

/** Window-level adapter; the full TmuxServer (server.ts) extends it. */
export class CliTmux implements TmuxAdapter {
  readonly sessionName: string;
  readonly socket: string;
  /** Absolute tmux path when found on PATH (placeholders run it from inside panes). */
  readonly tmuxBin: string;
  protected readonly base: string[];
  private readonly helper: string | undefined;
  protected readonly submitDelayMs: number;
  protected readonly clientEnv: Record<string, string>;
  /** UTF-8 LANG given to a server that has no locale (`utf8LocaleEnv`, or the daemon's own UTF-8 LANG). */
  protected readonly serverLang: string | undefined;

  constructor(opts: CreateTmuxOptions) {
    if (!/^[A-Za-z0-9_-]+$/.test(opts.sessionName)) {
      throw new CcxError("bad_request", `invalid tmux session name "${opts.sessionName}"`);
    }
    this.sessionName = opts.sessionName;
    this.socket = resolveSocket(opts.socket);
    const bin = opts.tmuxBin ?? "tmux";
    this.tmuxBin = isAbsolute(bin) ? bin : (Bun.which(bin) ?? bin);
    // -u: the client is UTF-8 whatever the locale (launchd gives no LANG). Without it tmux escapes tabs in
    // -F output and draws `❯` as `_` for attached clients.
    this.base = [this.tmuxBin, "-u", "-L", this.socket];
    this.helper = opts.helper;
    this.submitDelayMs = opts.submitDelayMs ?? 300;
    const source = opts.env ?? process.env;
    const localeEnv = opts.localeEnv ?? utf8LocaleEnv(source);
    this.clientEnv = { ...tmuxClientEnv(source), ...localeEnv };
    const own = !source.LC_ALL && !source.LC_CTYPE && /utf-?8/i.test(source.LANG ?? "") ? source.LANG : undefined;
    this.serverLang = localeEnv.LANG ?? own;
  }

  async serverRunning(): Promise<boolean> {
    return (await this.run(["list-sessions"])).code === 0;
  }

  /**
   * Pid of the tmux server on the socket, or undefined when none runs. A different pid than before means the server
   * died and another one started (e.g. a tab was opened in between): every window was lost.
   */
  async serverPid(): Promise<number | undefined> {
    const r = await this.run(["display-message", "-p", "#{pid}"]);
    if (r.code !== 0) return undefined;
    const pid = Number(r.stdout.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  /** Live panes on the server (each holds a pty), view sessions not double-counted; 0 when none runs. */
  async livePanes(): Promise<number> {
    return (await this.overview())?.livePanes ?? 0;
  }

  async ensureSession(): Promise<void> {
    if (await this.hasSession()) return;
    const args = ["new-session", "-d", "-s", this.sessionName, "-n", TMUX_PLACEHOLDER_WINDOW];
    const r = (await this.startHeld(args)) ?? (await this.run(args));
    // A concurrent ensureSession may have won the race; that is fine.
    if (r.code !== 0 && !(await this.hasSession())) throw tmuxError("new-session", r);
  }

  /**
   * Runs the `new-session` that starts the server through the helper (access/helper.ts), so that macOS keeps asking
   * about the helper after this daemon is gone. undefined: there is none, or it failed; start without it.
   */
  private async startHeld(args: readonly string[]): Promise<ExecResult | undefined> {
    if (!this.helper) return undefined;
    // `hold` reads the server's pid from the output.
    const argv = [this.helper, "hold", ...this.base, ...args, "-P", "-F", "#{pid}"];
    // tmux opens its working folder first: in a protected one it would wait there for the user's answer. Windows are
    // given their own (newWindow).
    const r = await exec(argv, { env: this.clientEnv, cwd: "/" }).catch(() => undefined);
    return r?.code === HELPER_FAILED ? undefined : r;
  }

  async newWindow(
    name: string,
    cwd: string,
    env: Env,
    cmd: readonly string[],
    opts: { kind?: CcxWindowKind } = {},
  ): Promise<void> {
    checkWindowName(name);
    const argv = commandArgv(cmd);
    const envArgs = envFlags(env);
    const dir = await accessibleCwd(cwd);
    await this.ensureSession();
    if (await this.hasWindow(name)) throw new CcxError("conflict", `tmux window "${name}" already exists`);
    const target = this.target(name);
    // One tmux invocation (commands separated by ";"), so the window gets remain-on-exit before the
    // real command runs: a command that exits instantly still leaves a dead pane to inspect/respawn.
    const undo = () => this.run(["kill-window", "-t", target]);
    const r = await this.runForking(
      [
        ...["new-window", "-d", "-n", name, "-t", `=${this.sessionName}:`, "-c", dir, "--", ...HOLD_CMD, ";"],
        ...windowOptions(target, opts.kind ?? "thread"),
        ...["respawn-pane", "-k", "-t", target, "-c", dir, ...envArgs, "--", ...argv],
      ],
      {
        undo,
        // tmux runs the whole list before it looks at an exit, so the options still come first.
        direct: [
          ...["new-window", "-d", "-n", name, "-t", `=${this.sessionName}:`, "-c", dir, ...envArgs, "--", ...argv],
          ...[";", ...windowOptions(target, opts.kind ?? "thread").slice(0, -1)],
        ],
      },
    );
    if (r.code !== 0) {
      await undo();
      throw tmuxError("new-window", r);
    }
  }

  async respawn(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void> {
    checkWindowName(name);
    const argv = commandArgv(cmd);
    const envArgs = envFlags(env);
    const target = this.target(name);
    const dir = await accessibleCwd(cwd);
    const win = (await this.listWindows()).find((w) => w.name === name);
    // Never respawn a window ccx did not create (a user shell that happens to carry the name).
    if (!win?.managed) throw new CcxError("not_found", `tmux window "${name}" not found`);
    const r = await this.runForking([
      ...windowOptions(target, win.ccxKind ?? "thread"),
      // The window no longer runs a placeholder: a later window switch must not signal a channel
      // nobody waits on (that latch would release the next placeholder of this thread at once, D29.4).
      ...["set-option", "-w", "-q", "-u", "-t", target, LAZY_OPTION, ";"],
      ...["respawn-pane", "-k", "-t", target, "-c", dir, ...envArgs, "--", ...argv],
    ]);
    if (r.code !== 0) throw tmuxError("respawn-pane", r, name);
  }

  async killWindow(name: string): Promise<boolean> {
    checkWindowName(name);
    // Only windows ccx created: a user window in session `ccx` is never killed.
    if (!(await this.listWindows()).some((w) => w.name === name && w.managed)) return false;
    // tmux would move a terminal that shows this window to another one, and what is typed there with it.
    const views = await this.run(["list-sessions", "-F", "#{session_name}\t#{window_name}"]);
    for (const line of views.code === 0 ? views.stdout.split("\n") : []) {
      const [session = "", shown] = line.split("\t");
      if (shown === name && session.startsWith(TMUX_VIEW_SESSION_PREFIX)) {
        await this.run(["kill-session", "-t", `=${session}`]);
      }
    }
    const r = await this.run(["kill-window", "-t", this.target(name)]);
    if (r.code !== 0) {
      if (!(await this.hasWindow(name))) return false;
      throw tmuxError("kill-window", r, name);
    }
    return true;
  }

  async listWindows(): Promise<CcxTmuxWindowInfo[]> {
    const r = await this.run(["list-windows", "-t", `=${this.sessionName}`, "-F", LIST_FORMAT]);
    if (r.code !== 0) return []; // no server or no session
    return r.stdout.split("\n").flatMap((line) => parseWindow(line) ?? []);
  }

  /** What the periodic jobs read of the server, in one tmux invocation (feed.ts); undefined when none runs. */
  async overview(): Promise<TmuxOverview | undefined> {
    const r = await this.run([
      ...["display-message", "-p", "S\t#{pid}\t#{socket_path}", ";"],
      ...["list-panes", "-a", "-F", "P\t#{pane_id}\t#{pane_dead}\t#{window_panes}", ";"],
      // Last: without the session it fails, and tmux stops at the first failing command.
      ...["list-windows", "-t", `=${this.sessionName}`, "-F", `W\t${LIST_FORMAT}`],
    ]);
    const live = new Set<string>();
    const out: TmuxOverview = { pid: 0, socketPath: "", livePanes: 0, split: false, windows: [] };
    for (const line of r.stdout.split("\n")) {
      const [kind, a = "", b = "", c = ""] = line.split("\t", 4);
      if (kind === "S") {
        out.pid = Number(a);
        out.socketPath = b;
      } else if (kind === "P") {
        if (b === "0") live.add(a);
        if (Number(c) > 1) out.split = true;
      } else if (kind === "W") {
        const w = parseWindow(line.slice(2));
        if (w) out.windows.push(w);
      }
    }
    out.livePanes = live.size;
    return Number.isInteger(out.pid) && out.pid > 0 ? out : undefined;
  }

  async hasWindow(name: string): Promise<boolean> {
    return (await this.listWindows()).some((w) => w.name === name);
  }

  async sendKeys(name: string, keys: readonly string[]): Promise<void> {
    checkWindowName(name);
    for (const key of keys) {
      if (!KEY_NAME.test(key)) throw new CcxError("bad_request", `invalid tmux key name "${key}"`);
    }
    if (keys.length === 0) return;
    const target = this.target(name);
    const r = await this.run([...cancelCopyMode(target), "send-keys", "-t", target, ...keys]);
    if (r.code !== 0) throw tmuxError("send-keys", r, name);
  }

  async paste(name: string, rawText: string, opts: { submit?: boolean } = {}): Promise<void> {
    checkWindowName(name);
    // Control characters are dropped: an ESC could close the bracketed paste early ("\x1b[201~")
    // and turn the rest of the text into keystrokes (e.g. answering a permission dialog).
    const text = stripControl(rawText);
    const target = this.target(name);
    if (!(await this.hasWindow(name))) throw new CcxError("not_found", `tmux window "${name}" not found`);
    if (text.length > 0) {
      const buffer = `ccx-${name}-${randomBytes(4).toString("hex")}`;
      const load = await this.run(["load-buffer", "-b", buffer, "-"], text);
      if (load.code !== 0) throw tmuxError("load-buffer", load, name);
      // -p: bracketed paste (if the app enabled it); -d: delete the buffer afterwards.
      const r = await this.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", target]);
      if (r.code !== 0) {
        await this.run(["delete-buffer", "-b", buffer]);
        throw tmuxError("paste-buffer", r, name);
      }
      if (opts.submit !== false && this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
    }
    if (opts.submit !== false) await this.sendKeys(name, ["Enter"]);
  }

  async capture(name: string, opts: CaptureOptions = {}): Promise<string> {
    checkWindowName(name);
    const args = ["capture-pane", "-p", "-t", this.target(name)];
    if (opts.ansi) args.push("-e");
    const scrollback = Math.max(0, Math.floor(opts.scrollback ?? 0));
    if (scrollback > 0) args.push("-S", String(-scrollback));
    const r = await this.run(args);
    if (r.code !== 0) throw tmuxError("capture-pane", r, name);
    return r.stdout;
  }

  protected async hasSession(): Promise<boolean> {
    return (await this.run(["has-session", "-t", `=${this.sessionName}`])).code === 0;
  }

  /** Exact-match target for a window of our session. */
  protected target(name: string): string {
    return `=${this.sessionName}:=${name}`;
  }

  /**
   * `run` for a command list that starts a process in a pane. respawn-pane gives its pane's terminal back and asks for
   * a new one at once; macOS then hands out the same one and refuses it ("Device not configured") while the process
   * just killed still has it open. So a refusal is tried again a moment later, and only one that lasts is reported
   * (ptyExhausted). A new window tries again without the respawn: `undo` removes the failed one, `direct` starts the
   * command in it right away.
   */
  protected async runForking(
    args: readonly string[],
    newWindow?: { undo: () => Promise<unknown>; direct: readonly string[] },
  ): Promise<ExecResult> {
    let r = await this.run(args);
    for (const wait of [100, 300]) {
      if (r.code === 0 || !ptyExhausted(r.stderr)) return r;
      await newWindow?.undo();
      await Bun.sleep(wait);
      r = await this.run(newWindow?.direct ?? args);
    }
    return r;
  }

  /** Every tmux call: argv only, scrubbed env (D27), never a shell. */
  protected run(args: readonly string[], stdin?: string): Promise<ExecResult> {
    return exec([...this.base, ...args], { stdin, env: this.clientEnv });
  }
}

/**
 * Leave copy mode first, in the same command list as the keys that follow: a key sent into a pane in copy mode is
 * looked up in the mode's table and never reaches the program (server.ts, copyModeArgs).
 */
export function cancelCopyMode(target: string): string[] {
  return ["if-shell", "-F", "-t", target, "#{pane_in_mode}", `send-keys -X -t ${target} cancel`, ";"];
}

/** Per-window options (incl. the ownership marker), each followed by the ";" command separator. */
export function windowOptions(target: string, kind: CcxWindowKind = "thread"): string[] {
  return [
    ["remain-on-exit", "on"],
    ["automatic-rename", "off"],
    ["allow-rename", "off"],
    [KIND_OPTION, kind],
  ].flatMap(([option, value]) => ["set-option", "-w", "-t", target, option as string, value as string, ";"]);
}

/**
 * `-c` is format-expanded by tmux (`#(...)` would run a shell command): escape `#` as `##`. A trailing
 * ";" does not survive tmux's argv parsing there, so such paths are rejected. tmux silently falls back
 * to $HOME for a missing directory, so the directory must exist.
 */
/**
 * The one gate every window/pane launch passes (new-window, respawn, lazy placeholders): a macOS privacy folder must
 * be accessible (FolderGate.require: waits briefly for the probe, else 503 `unavailable` naming the folder to
 * allow) before tmux is asked to start anything in it; then cwdArg's checks.
 */
export async function accessibleCwd(cwd: string): Promise<string> {
  if (!isAbsolute(cwd) || cwd.endsWith(";")) throw new CcxError("bad_request", `invalid working directory "${cwd}"`);
  await folderGate().require(cwd);
  return cwdArg(cwd);
}

export function cwdArg(cwd: string): string {
  if (!isAbsolute(cwd) || cwd.endsWith(";")) throw new CcxError("bad_request", `invalid working directory "${cwd}"`);
  // A macOS privacy folder not known to be accessible: no stat on the event loop (it would block on the TCC
  // prompt). tmux changes into it in the pane's own process.
  if (folderGate().mayTouch(cwd) && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CcxError("not_found", `working directory "${cwd}" does not exist`);
  }
  return cwd.replaceAll("#", "##");
}

export function checkWindowName(name: string): void {
  if (!WINDOW_NAME.test(name) || name === TMUX_PLACEHOLDER_WINDOW) {
    throw new CcxError("bad_request", `invalid tmux window name "${name}"`);
  }
}

export function envFlags(env: Env): string[] {
  const flags: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY.test(key)) throw new CcxError("bad_request", `invalid environment variable name "${key}"`);
    // tmux would treat an argument ending in ";" as a command separator (see commandArgv).
    if (value.endsWith(";")) throw new CcxError("bad_request", `environment value of ${key} must not end with ";"`);
    flags.push("-e", `${key}=${value}`);
  }
  return flags;
}

/**
 * Wraps `cmd` so tmux execs it verbatim. Two tmux argv hazards are avoided:
 * - tmux splits its argv into separate tmux commands at ANY argument ending in ";" (["hi;",
 *   "kill-server"] would run kill-server), and its `\\;` unescaping differs between commands and
 *   versions. So every element gets a "." appended and the fixed /bin/sh prelude strips it again.
 * - tmux runs a single-argument command through `sh -c` (re-parsing it as shell syntax); the
 *   wrapper always passes several arguments, so tmux execs /bin/sh directly.
 * The prelude only rotates "$@" and execs it: user strings are never evaluated as shell code.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion, not a JS template.
const EXEC_PRELUDE = 'n=$#; for a in "$@"; do set -- "$@" "${a%?}"; done; shift "$n"; exec "$@"';

export function commandArgv(cmd: readonly string[]): string[] {
  if (cmd.length === 0 || cmd[0] === "") throw new CcxError("bad_request", "empty command");
  return ["/bin/sh", "-c", EXEC_PRELUDE, "ccx-exec", ...cmd.map((arg) => `${arg}.`)];
}

export function tmuxError(op: string, r: ExecResult, window?: string): CcxError {
  const msg = r.stderr.trim() || `exit ${r.code}`;
  if (window && /can't find (window|session|pane)|no server running|no such file/i.test(msg)) {
    return new CcxError("not_found", `tmux window "${window}" not found`);
  }
  return ptyExhausted(msg) ?? new CcxError("internal", `tmux ${op} failed: ${msg}`);
}

/**
 * tmux could not start a process in a new pane because the Mac has no free pseudo-terminal (or no process slot):
 * `fork failed: Device not configured` (macOS pty exhaustion, QA 2026-12-15), `forkpty`, `out of pty devices`,
 * `Resource temporarily unavailable`. A clear 503 that names the cause and what to do; undefined for anything else.
 */
export function ptyExhausted(msg: string): CcxError | undefined {
  if (
    !/fork failed|forkpty|device not configured|out of pty|no more ptys|resource temporarily unavailable/i.test(msg)
  ) {
    return undefined;
  }
  return new CcxError(
    "unavailable",
    `the Mac has no free terminal left (tmux: ${msg}): too many shells are open. Close shells you no longer use ` +
      "(End Shell, or `exit` in them; GET /v1/health → shells.live counts ccx's), then try again",
  );
}
