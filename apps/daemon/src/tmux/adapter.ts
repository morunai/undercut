/**
 * TmuxAdapter over the tmux CLI (SPEC §4.1). Every call is an argv array passed to Bun.spawn; user
 * text only ever reaches tmux through stdin (load-buffer), never through argv parsing or a shell.
 */
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CcxError } from "../errors";
import {
  type CaptureOptions,
  type Env,
  TMUX_PLACEHOLDER_WINDOW,
  type TmuxAdapter,
  type TmuxOptions,
  type TmuxWindowInfo,
} from "../interfaces";
import { stripControl } from "../text";
import { type ExecResult, exec } from "./exec";

export interface CreateTmuxOptions extends TmuxOptions {
  /**
   * Pause between the bracketed paste and the submitting Enter. Claude Code's TUI can swallow an
   * Enter that arrives in the same read as the paste (M0 drivers use ~300 ms). Default 300.
   */
  submitDelayMs?: number;
}

/** Thread ids (`thr_<ulid>`) and similar: no `:`/`.`/whitespace, not all digits (tmux would read an index). */
const WINDOW_NAME = /^(?=.*[A-Za-z_-])[A-Za-z0-9_-]{1,64}$/;
/** tmux key names with optional C-/M-/S- modifiers ("Enter", "C-c", "Escape", "BSpace", "F5"). */
const KEY_NAME = /^(?:[CMS]-){0,3}[A-Za-z0-9]{1,12}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Inert process a new window runs while its options are applied, before respawn swaps in `cmd`. */
const HOLD_CMD = ["sleep", "2147483647"];
const LIST_FORMAT = "#{window_index}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}\t#{window_name}";

export function createTmux(opts: CreateTmuxOptions): TmuxAdapter {
  return new CliTmux(opts);
}

class CliTmux implements TmuxAdapter {
  readonly sessionName: string;
  private readonly base: string[];
  private readonly submitDelayMs: number;

  constructor(opts: CreateTmuxOptions) {
    if (!/^[A-Za-z0-9_-]+$/.test(opts.sessionName)) {
      throw new CcxError("bad_request", `invalid tmux session name "${opts.sessionName}"`);
    }
    this.sessionName = opts.sessionName;
    this.base = [opts.tmuxBin ?? "tmux", ...(opts.socket ? ["-L", opts.socket] : [])];
    this.submitDelayMs = opts.submitDelayMs ?? 300;
  }

  async serverRunning(): Promise<boolean> {
    return (await this.run(["list-sessions"])).code === 0;
  }

  async ensureSession(): Promise<void> {
    if (await this.hasSession()) return;
    const r = await this.run(["new-session", "-d", "-s", this.sessionName, "-n", TMUX_PLACEHOLDER_WINDOW]);
    // A concurrent ensureSession may have won the race; that is fine.
    if (r.code !== 0 && !(await this.hasSession())) throw tmuxError("new-session", r);
  }

  async newWindow(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void> {
    checkWindowName(name);
    const argv = commandArgv(cmd);
    const envArgs = envFlags(env);
    const dir = cwdArg(cwd);
    await this.ensureSession();
    if (await this.hasWindow(name)) throw new CcxError("conflict", `tmux window "${name}" already exists`);
    const target = this.target(name);
    // One tmux invocation (commands separated by ";"), so the window gets remain-on-exit before the
    // real command runs: a command that exits instantly still leaves a dead pane to inspect/respawn.
    const r = await this.run([
      ...["new-window", "-d", "-n", name, "-t", `=${this.sessionName}:`, "-c", dir, "--", ...HOLD_CMD, ";"],
      ...windowOptions(target),
      ...["respawn-window", "-k", "-t", target, "-c", dir, ...envArgs, "--", ...argv],
    ]);
    if (r.code !== 0) {
      await this.run(["kill-window", "-t", target]);
      throw tmuxError("new-window", r);
    }
  }

  async respawn(name: string, cwd: string, env: Env, cmd: readonly string[]): Promise<void> {
    checkWindowName(name);
    const argv = commandArgv(cmd);
    const envArgs = envFlags(env);
    const target = this.target(name);
    const dir = cwdArg(cwd);
    if (!(await this.hasWindow(name))) throw new CcxError("not_found", `tmux window "${name}" not found`);
    const r = await this.run([
      ...windowOptions(target),
      ...["respawn-window", "-k", "-t", target, "-c", dir, ...envArgs, "--", ...argv],
    ]);
    if (r.code !== 0) throw tmuxError("respawn-window", r, name);
  }

  async killWindow(name: string): Promise<boolean> {
    checkWindowName(name);
    if (!(await this.hasWindow(name))) return false;
    const r = await this.run(["kill-window", "-t", this.target(name)]);
    if (r.code !== 0) {
      if (!(await this.hasWindow(name))) return false;
      throw tmuxError("kill-window", r, name);
    }
    return true;
  }

  async listWindows(): Promise<TmuxWindowInfo[]> {
    const r = await this.run(["list-windows", "-t", `=${this.sessionName}`, "-F", LIST_FORMAT]);
    if (r.code !== 0) return []; // no server or no session
    const out: TmuxWindowInfo[] = [];
    for (const line of r.stdout.split("\n")) {
      if (!line) continue;
      const [index, dead, pid, command, ...rest] = line.split("\t");
      const name = rest.join("\t");
      if (name === TMUX_PLACEHOLDER_WINDOW) continue;
      const panePid = Number(pid);
      out.push({
        name,
        index: Number(index),
        paneDead: dead === "1",
        ...(pid && Number.isInteger(panePid) && panePid > 0 ? { panePid } : {}),
        ...(command ? { currentCommand: command } : {}),
      });
    }
    return out;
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
    const r = await this.run(["send-keys", "-t", this.target(name), ...keys]);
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

  private async hasSession(): Promise<boolean> {
    return (await this.run(["has-session", "-t", `=${this.sessionName}`])).code === 0;
  }

  /** Exact-match target for a window of our session. */
  private target(name: string): string {
    return `=${this.sessionName}:=${name}`;
  }

  private run(args: readonly string[], stdin?: string): Promise<ExecResult> {
    return exec([...this.base, ...args], { stdin });
  }
}

/** Per-window options, each followed by the ";" command separator. */
function windowOptions(target: string): string[] {
  return [
    ["remain-on-exit", "on"],
    ["automatic-rename", "off"],
    ["allow-rename", "off"],
  ].flatMap(([option, value]) => ["set-option", "-w", "-t", target, option as string, value as string, ";"]);
}

/**
 * `-c` is format-expanded by tmux (`#(...)` would run a shell command): escape `#` as `##`. A trailing
 * ";" does not survive tmux's argv parsing there, so such paths are rejected. tmux silently falls back
 * to $HOME for a missing directory, so the directory must exist.
 */
function cwdArg(cwd: string): string {
  if (!isAbsolute(cwd) || cwd.endsWith(";")) throw new CcxError("bad_request", `invalid working directory "${cwd}"`);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CcxError("not_found", `working directory "${cwd}" does not exist`);
  }
  return cwd.replaceAll("#", "##");
}

function checkWindowName(name: string): void {
  if (!WINDOW_NAME.test(name) || name === TMUX_PLACEHOLDER_WINDOW) {
    throw new CcxError("bad_request", `invalid tmux window name "${name}"`);
  }
}

function envFlags(env: Env): string[] {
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

function commandArgv(cmd: readonly string[]): string[] {
  if (cmd.length === 0 || cmd[0] === "") throw new CcxError("bad_request", "empty command");
  return ["/bin/sh", "-c", EXEC_PRELUDE, "ccx-exec", ...cmd.map((arg) => `${arg}.`)];
}

function tmuxError(op: string, r: ExecResult, window?: string): CcxError {
  const msg = r.stderr.trim() || `exit ${r.code}`;
  if (window && /can't find (window|session|pane)|no server running|no such file/i.test(msg)) {
    return new CcxError("not_found", `tmux window "${window}" not found`);
  }
  return new CcxError("internal", `tmux ${op} failed: ${msg}`);
}
