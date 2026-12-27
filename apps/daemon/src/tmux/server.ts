/**
 * TmuxServer over the tmux CLI on the dedicated socket (`tmux -L ccx`, DECISIONS-2026-12-13 / Q11):
 * server options and hooks (D27, D29.5), lazy placeholder windows and their single release (D29), pane-level
 * operations addressed by `%pane_id` (D27, D28), bracketed paste through a named buffer (D25.3, S5), and one
 * grouped view session per attached client (D32, S11).
 *
 * Single release (D29.4). `tmux wait-for -S` latches when nobody waits, and a latch left behind would release
 * the next placeholder of that thread at once. So a signal is only ever sent while the window still carries the
 * `@ccx_lazy` user option, and the same tmux command list clears it. The daemon's release() and the
 * session-window-changed / client-attached hooks all use that one guarded command, so any number of opens,
 * tab switches and attaches signal a placeholder exactly once, and never a window that runs claude.
 */
import { randomUUID } from "node:crypto";
import { CcxError } from "../errors";
import {
  type CaptureOptions,
  type LaunchSpec,
  type LazyWindowSpec,
  TMUX_OPEN_CHANNEL_PREFIX,
  TMUX_VIEW_SESSION_PREFIX,
  type TmuxPaneRef,
  type TmuxServer,
  type TmuxServerConfig,
} from "../interfaces";
import { singleLine } from "../text";
import {
  accessibleCwd,
  CliTmux,
  type CreateTmuxOptions,
  cancelCopyMode,
  checkWindowName,
  commandArgv,
  envFlags,
  HOLD_OPTION,
  LAZY_OPTION,
  ptyExhausted,
  tmuxError,
  windowOptions,
} from "./adapter";
import { isScrubbedClaudeVar, TRUECOLOR_ENV } from "./env";
import { lazyPlaceholderCommand } from "./lazy";
import { sanitizePaste } from "./text";

/** `%<n>`: tmux pane ids. Targets by id survive window renames (D27). */
export const PANE_ID = /^%\d{1,9}$/;
/** View client ids (`ccx-view-<id>`): same alphabet as window names. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,48}$/;
/** tmux key names with optional C-/M-/S- modifiers ("Enter", "C-c", "Escape", "Down", "F5"). */
const KEY_NAME = /^(?:[CMS]-){0,3}[A-Za-z0-9]{1,12}$/;
/** Scrollback kept per pane (the TUI redraws, but `ccx attach` users scroll). */
const HISTORY_LIMIT = "50000";

/**
 * Copy mode is only a scrolled-back view in ccx (the wheel and Find enter it), never a keyboard mode: a key typed
 * while scrolled back snaps to live AND reaches the program, as in Terminal.app. Stock tmux swallows it (an unbound
 * key in a mode table is dropped; q / Escape / C-c only leave the mode). So both copy-mode tables keep only the
 * mouse (wheel scroll, drag / double / triple click select, copied to the client through OSC 52), and `Any` other
 * key cancels the mode and sends itself again (`send-keys` without a key sends the key that ran the binding). Costs
 * nothing while live: the mode tables are only looked up while the pane is in copy mode.
 *
 * Two kinds of events also land on `Any` and must keep the view: unbound mouse events (`#{mouse_pane}` is set only
 * for them) and focus reports (FocusIn / FocusOut have no key names, so they cannot be bound). tmux clears the
 * client's `focused` flag before it handles a FocusOut and sets it before a FocusIn, but its focus hooks may run
 * before or after the key. So: a FocusOut is "not focused"; the FocusOut hook marks the client's session
 * (FOCUS_OPTION; every app tab is its own view session with one client, D32), and a FocusIn is "focused but still
 * marked". The mark is cleared by that FocusIn: by `Any` in copy mode, by the FocusIn hook otherwise.
 */
export const COPY_MODE_TABLES = ["copy-mode", "copy-mode-vi"] as const;
export const FOCUS_OPTION = "@ccx_unfocused";
const FOCUSED = "#{m:*focused*,#{client_flags}}";
const IS_KEY = `#{&&:#{?mouse_pane,0,1},#{&&:${FOCUSED},#{?${FOCUS_OPTION},0,1}}}`;
export const COPY_MODE_ANY = [
  ...["if-shell", "-F", IS_KEY, "send-keys -X cancel ; send-keys"],
  `if-shell -F "${FOCUSED}" "set-option -u ${FOCUS_OPTION}"`,
];
/** On the view session a selection was made in: only that client's leaving ends it, not another one's. */
const SELECTED_OPTION = "@ccx_selected";
/**
 * A mouse selection is copied when the button is released and stays highlighted, in the view it was made in (stock
 * tmux clears it and jumps to live at once). A click drops it; so does typing (`Any`). At the live screen the click
 * also leaves copy mode, where output is held back; scrolled back, it keeps the view. Leaving the terminal (another
 * app or tab: FOCUS_OUT) ends a selection at the live screen too, or the pane would stand still while nobody looks.
 *
 * The copy waits a moment: until the client has drawn the mode it just entered, tmux drops the OSC 52 (every double
 * click, a quick drag). `stop-selection` pins the selection, or scrolling would extend it.
 */
const COPY = [
  ...["run-shell", "-d", "0.1", "\\;"],
  ...["if-shell", "-F", "#{selection_present}", "send-keys -X copy-pipe-no-clear ; send-keys -X stop-selection"],
  ...["\\;", "set-option", SELECTED_OPTION, "1"],
];
const DROP_SELECTION = ["if-shell", "-F", "#{scroll_position}", "send-keys -X clear-selection", "send-keys -X cancel"];
/** The drag came back to where it started: nothing is selected, and copying it would empty the clipboard. */
const EMPTY_SELECTION =
  "#{&&:#{==:#{selection_start_x},#{selection_end_x}},#{==:#{selection_start_y},#{selection_end_y}}}";
/** Set on the view session of a client that sends one wheel report per line (setLineScroll); others get tmux's five. */
const LINE_SCROLL_OPTION = "@ccx_line_scroll";
function wheel(command: string): string[] {
  return ["if-shell", "-F", `#{${LINE_SCROLL_OPTION}}`, `send-keys -X ${command}`, `send-keys -X -N 5 ${command}`];
}
/** tmux's mouse bindings of both copy-mode tables, with the above; `\;` separates the commands of one binding. */
const COPY_MODE_MOUSE: readonly (readonly [string, ...string[]])[] = [
  ["MouseDown1Pane", "select-pane", "\\;", ...DROP_SELECTION],
  ["MouseDrag1Pane", "select-pane", "\\;", "send-keys", "-X", "begin-selection"],
  ["MouseDragEnd1Pane", "if-shell", "-F", EMPTY_SELECTION, commandString(DROP_SELECTION), commandString(COPY)],
  ["WheelUpPane", "select-pane", "\\;", ...wheel("scroll-up")],
  // Back at the live screen the mode ends, also when a drag (not the wheel) started it.
  ["WheelDownPane", "select-pane", "\\;", ...wheel("scroll-down-and-cancel")],
  ["DoubleClick1Pane", "select-pane", "\\;", "send-keys", "-X", "select-word", "\\;", ...COPY],
  ["TripleClick1Pane", "select-pane", "\\;", "send-keys", "-X", "select-line", "\\;", ...COPY],
];

/** Copy mode at the live screen: only a selection keeps it there. */
const SELECTING_LIVE = `#{&&:#{${SELECTED_OPTION}},#{&&:#{pane_in_mode},#{==:#{scroll_position},0}}}`;

/**
 * The wheel over a program with the mouse on. One that asks for every movement (Claude Code) gets every report. Others
 * expect one per wheel notch (vim scrolls three lines for it), so a line-scroll client's reports, one per line of
 * travel and three per notch, reach them one in three.
 */
const WHEEL_COUNT_OPTION = "@ccx_wheel_count";
const COARSE_PROGRAM = `#{&&:#{${LINE_SCROLL_OPTION}},#{&&:#{mouse_any_flag},#{!:#{mouse_all_flag}}}}`;
const ONE_IN_THREE = [
  `set-option -F ${WHEEL_COUNT_OPTION} "#{e|m:#{e|+:#{${WHEEL_COUNT_OPTION}},1},3}"`,
  `if-shell -F "#{==:#{${WHEEL_COUNT_OPTION}},1}" "send-keys -M"`,
].join(" ; ");
const LIVE_WHEEL: readonly (readonly [string, string])[] = [
  // tmux's own binding of the root table: the program's, else into the history.
  ["WheelUpPane", 'if-shell -F "#{||:#{alternate_on},#{mouse_any_flag}}" "send-keys -M" "copy-mode -e"'],
  ["WheelDownPane", "send-keys -M"],
];

/** Double and triple clicks at the live screen: tmux's own bindings, but the selection stays. */
const LIVE_MOUSE: readonly (readonly [string, string])[] = [
  ["DoubleClick1Pane", "select-word"],
  ["TripleClick1Pane", "select-line"],
];

/**
 * tmux's own middle click without its `paste -p`: what the mouse selected last (a tmux buffer) must not end up in a
 * shell or in Claude by a stray click. A program that takes the mouse still gets it.
 */
const LIVE_MIDDLE_CLICK = [
  ...["bind-key", "-T", "root", "MouseDown2Pane", "select-pane", "-t", "=", "\\;"],
  ...["if-shell", "-F", "#{||:#{pane_in_mode},#{mouse_any_flag}}", "send-keys -M"],
];

/** The words of a binding as one command string (an if-shell branch). */
function commandString(words: readonly string[]): string {
  return words.map((w) => (w === "\\;" ? ";" : /^[\w.-]+$/.test(w) ? w : `"${w}"`)).join(" ");
}

/** One command list: the copy-mode tables above, rebuilt from scratch (idempotent; also replaces older setups). */
export function copyModeArgs(): string[] {
  const args: string[] = [];
  for (const table of COPY_MODE_TABLES) {
    args.push("unbind-key", "-a", "-T", table, ";", "bind-key", "-T", table, "Any", ...COPY_MODE_ANY, ";");
    for (const [key, ...command] of COPY_MODE_MOUSE) args.push("bind-key", "-T", table, key, ...command, ";");
  }
  for (const [key, select] of LIVE_MOUSE) {
    args.push("bind-key", "-T", "root", key, "select-pane", "-t", "=", "\\;");
    args.push("if-shell", "-F", "#{||:#{pane_in_mode},#{mouse_any_flag}}", "send-keys -M");
    args.push(`copy-mode ; send-keys -X ${select} ; ${commandString(COPY)}`, ";");
  }
  args.push(...LIVE_MIDDLE_CLICK, ";");
  for (const [key, otherwise] of LIVE_WHEEL) {
    args.push("bind-key", "-T", "root", key, "if-shell", "-F", COARSE_PROGRAM, ONE_IN_THREE, otherwise, ";");
  }
  // Session of the hook's client (its view session); tmux 3.3+ (on 3.2 a focus report leaves copy mode).
  args.push("set-hook", "-g", "client-focus-out", `set-option ${FOCUS_OPTION} 1`, ";");
  args.push("set-hook", "-g", "client-focus-out[1]", `if-shell -F "${SELECTING_LIVE}" "send-keys -X cancel"`, ";");
  args.push("set-hook", "-g", "client-focus-out[2]", `set-option -u ${SELECTED_OPTION}`, ";");
  args.push("set-hook", "-g", "client-focus-in", `if-shell -F "#{?pane_in_mode,0,1}" "set-option -u ${FOCUS_OPTION}"`);
  return args;
}

/**
 * Guarded release (see the file comment). Expanded by `run-shell -C` in the context of the target window:
 * only a live pane whose window still has `@ccx_lazy` is signalled, and the option is cleared in the same
 * command list. `extra` runs after the signal (release() uses it to learn whether it signalled).
 */
function guardedRelease(extra = ""): string {
  const lazy = `#{${LAZY_OPTION}}`;
  const body = `wait-for -S ${TMUX_OPEN_CHANNEL_PREFIX}${lazy} ; set-option -w -t #{window_id} -u ${LAZY_OPTION}${extra}`;
  // Never while held (HOLD_OPTION: the session is open in another terminal; take over first).
  return `#{?#{&&:#{&&:${lazy},#{!:#{pane_dead}}},#{!:#{${HOLD_OPTION}}}},${body},}`;
}

/** Hook command (D29.5): tmux formats are expanded by run-shell -C, never by a shell. */
export const RELEASE_HOOK = `run-shell -C "${guardedRelease()}"`;
const RELEASED_MARK = "ccx-released";

export interface CreateTmuxServerOptions extends CreateTmuxOptions {}

/**
 * The full TmuxServer (TmuxAdapter & TmuxServerControl & TmuxViewSessions). `socket` defaults to
 * DEFAULT_TMUX_SOCKET ("ccx"): the user's default tmux server is never used.
 */
export function createTmuxServer(opts: CreateTmuxServerOptions): CliTmuxServer {
  return new CliTmuxServer(opts);
}

/** Kept for existing callers; returns the full server implementation. */
export function createTmux(opts: CreateTmuxOptions): CliTmuxServer {
  return new CliTmuxServer(opts);
}

export class CliTmuxServer extends CliTmux implements TmuxServer {
  private releases = 0;

  // -- TmuxServerControl ------------------------------------------------------------------------

  async configureServer(config: TmuxServerConfig): Promise<void> {
    await this.ensureSession();
    const args: string[] = [
      ...["set-option", "-s", "focus-events", "on", ";"],
      // Truecolor through tmux (xterm.js/iTerm/Warp all do 24-bit) and no Esc delay for the Claude TUI. `usstyle`:
      // double/curly/dotted/dashed underlines (SGR 4:2…4:5) and underline colour (SGR 58) reach the client; without
      // it tmux sends every one of them as a plain underline, or drops it. `hyperlinks`: so does the address behind a
      // link's text (OSC 8), which Claude Code prints for a Markdown link.
      ...["set-option", "-s", "terminal-features[90]", "xterm-256color:RGB:usstyle:hyperlinks", ";"],
      ...["set-option", "-s", "escape-time", "10", ";"],
      // Wheel scrolls tmux history (the view is an alternate screen, so a client terminal has no scrollback of its
      // own and would turn the wheel into arrow keys for claude's prompt history). Copies reach the client
      // clipboard through OSC 52.
      ...["set-option", "-g", "mouse", "on", ";"],
      ...["set-option", "-s", "set-clipboard", "on", ";"],
      ...["set-option", "-g", "-w", "remain-on-exit", "on", ";"],
      ...["set-option", "-g", "history-limit", HISTORY_LIMIT, ";"],
      // Around a window fitted to a smaller screen (the phone's): empty, not dots (tmux 3.3; -q for older ones).
      ...["set-option", "-g", "-w", "-q", "fill-character", " ", ";"],
      ...["set-hook", "-g", "session-window-changed", RELEASE_HOOK, ";"],
      ...["set-hook", "-g", "client-attached", RELEASE_HOOK],
    ];
    const died = config.paneDiedCommand.trim();
    if (died) {
      // tmux single quotes have no escapes; a quote would end the run-shell argument early.
      if (died.includes("'") || /[\r\n]/.test(died)) {
        throw new CcxError("bad_request", "paneDiedCommand must be one line without single quotes");
      }
      args.push(";", "set-hook", "-g", "pane-died", `run-shell -b '${died}'`);
    } else {
      args.push(";", "set-hook", "-g", "-u", "pane-died");
    }
    // Truecolor for every claude in this server, also panes respawned without ccx's launch env (TRUECOLOR_ENV).
    for (const [name, value] of Object.entries(TRUECOLOR_ENV)) args.push(";", "set-environment", "-g", name, value);
    const r = await this.run(args);
    if (r.code !== 0) throw tmuxError("configure", r);
    // Its own call: tmux < 3.3 has no client-focus hooks, and the tables before them still apply.
    await this.run(copyModeArgs());
    await this.scrubServerEnv();
    await this.ensureServerLocale();
  }

  /**
   * D27: a server started by someone else (or by a daemon started from a ccx terminal tab) may carry CLAUDECODE /
   * session markers / ORCA_* / per-window CCX_* variables in its global or session environment. Runs on every
   * daemon start, so a tmux server that outlived the daemon is cleaned too (new windows and respawns read it).
   */
  /**
   * A UTF-8 LANG for new windows of a server that has no locale at all: one started by an older daemon under
   * launchd keeps running across daemon restarts (`utf8LocaleEnv`). A locale the server already has is kept.
   */
  private async ensureServerLocale(): Promise<void> {
    const lang = this.serverLang;
    if (!lang) return;
    const r = await this.run(["show-environment", "-g"]);
    if (r.code !== 0) return;
    const set = new Set(
      r.stdout
        .split("\n")
        .filter((line) => !line.startsWith("-"))
        .map((line) => line.split("=", 1)[0]),
    );
    if (["LC_ALL", "LC_CTYPE", "LANG"].some((name) => set.has(name))) return;
    const u = await this.run(["set-environment", "-g", "LANG", lang]);
    if (u.code !== 0) throw tmuxError("set-environment", u);
  }

  private async scrubServerEnv(): Promise<void> {
    const args: string[] = [];
    for (const scope of [["-g"], ["-t", `=${this.sessionName}`]]) {
      const r = await this.run(["show-environment", ...scope]);
      if (r.code !== 0) continue;
      const names = r.stdout
        .split("\n")
        .map((line) => (line.startsWith("-") ? line.slice(1) : line.split("=", 1)[0]) ?? "")
        .filter((name) => name && isScrubbedClaudeVar(name) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
      for (const name of names) args.push(...(args.length ? [";"] : []), "set-environment", ...scope, "-u", name);
    }
    if (args.length === 0) return;
    const u = await this.run(args);
    if (u.code !== 0) throw tmuxError("set-environment", u);
  }

  async paneRef(name: string): Promise<TmuxPaneRef | undefined> {
    checkWindowName(name);
    // Not display-message: with a missing target it silently answers for the current pane.
    const win = (await this.listWindows()).find((w) => w.name === name && w.managed);
    if (!win?.windowId || !win.paneId) return undefined;
    return { windowId: win.windowId, paneId: win.paneId };
  }

  async newLazyWindow(spec: LazyWindowSpec): Promise<TmuxPaneRef> {
    const { name, launch } = spec;
    checkWindowName(name);
    const placeholder = this.placeholder(name, spec.message ?? `thread ${name} · waiting for tab to open`, launch);
    const argv = commandArgv(placeholder);
    const envArgs = envFlags(launch.env);
    const dir = await accessibleCwd(spec.cwd);
    await this.ensureSession();
    if (await this.hasWindow(name)) throw new CcxError("conflict", `tmux window "${name}" already exists`);
    const target = this.target(name);
    // The option is set before the placeholder runs, so a release can never be lost or doubled (D29.4).
    const undo = () => this.run(["kill-window", "-t", target]);
    const args = [
      ...["new-window", "-d", "-n", name, "-t", `=${this.sessionName}:`, "-c", dir, "--", "sleep", "2147483647", ";"],
      ...windowOptions(target, "thread"),
      ...["set-option", "-w", "-t", target, LAZY_OPTION, name, ";"],
      ...["respawn-pane", "-k", "-t", target, "-c", dir, ...envArgs, "--", ...argv],
    ];
    const direct = [
      ...["new-window", "-d", "-n", name, "-t", `=${this.sessionName}:`, "-c", dir, ...envArgs, "--", ...argv, ";"],
      ...windowOptions(target, "thread"),
      ...["set-option", "-w", "-t", target, LAZY_OPTION, name],
    ];
    const r = await this.runForking(args, { undo, direct });
    if (r.code !== 0) {
      await undo();
      throw tmuxError("new-window", r);
    }
    const ref = await this.paneRef(name);
    if (!ref) throw new CcxError("internal", `tmux window "${name}" vanished after creation`);
    return ref;
  }

  /** Hold (or free) window `name`'s placeholder: a held placeholder is never released (HOLD_OPTION). */
  async setHold(name: string, held: boolean): Promise<void> {
    checkWindowName(name);
    if (!(await this.hasWindow(name))) return;
    const r = await this.run(
      held
        ? ["set-option", "-w", "-t", this.target(name), HOLD_OPTION, "1"]
        : ["set-option", "-w", "-t", this.target(name), "-u", HOLD_OPTION],
    );
    if (r.code !== 0 && (await this.hasWindow(name))) throw tmuxError("set-option", r, name);
  }

  /** D29.4: signal the placeholder of `name` once; a no-op when it is not (or no longer) lazy. */
  async release(name: string): Promise<void> {
    await this.tryRelease(name);
  }

  /** release() that resolves true when this call released the placeholder, false when there was nothing to. */
  async tryRelease(name: string): Promise<boolean> {
    checkWindowName(name);
    // run-shell -t with a missing window silently falls back to the current one: check first.
    if (!(await this.hasWindow(name))) throw new CcxError("not_found", `tmux window "${name}" not found`);
    const r = await this.run([
      "run-shell",
      "-t",
      this.target(name),
      "-C",
      guardedRelease(` ; display-message -p ${RELEASED_MARK}`),
    ]);
    this.releases++;
    if (r.code !== 0) {
      if (!(await this.hasWindow(name))) throw new CcxError("not_found", `tmux window "${name}" not found`);
      throw tmuxError("release", r, name);
    }
    return r.stdout.includes(RELEASED_MARK);
  }

  /** Counts tryRelease calls: a listing made before the last one may still call its window lazy (tmux/feed.ts). */
  released(): number {
    return this.releases;
  }

  /** true while window `name` runs a placeholder that has not been released. */
  async isLazy(name: string): Promise<boolean> {
    checkWindowName(name);
    return (await this.listWindows()).some((w) => w.name === name && w.lazy);
  }

  async respawnPane(paneId: string, launch: LaunchSpec, opts: { kill?: boolean } = {}): Promise<void> {
    checkPaneId(paneId);
    const argv = commandArgv(launch.cmd);
    const envArgs = envFlags(launch.env);
    const dir = await accessibleCwd(launch.cwd);
    const r = await this.runForking([
      ...["set-option", "-w", "-q", "-u", "-t", paneId, LAZY_OPTION, ";"],
      ...["respawn-pane", ...(opts.kill ? ["-k"] : []), "-t", paneId, "-c", dir, ...envArgs, "--", ...argv],
    ]);
    if (r.code !== 0) throw paneError("respawn-pane", r, paneId);
  }

  async parkPane(name: string, paneId: string, launch: LaunchSpec, message: string): Promise<void> {
    checkPaneId(paneId);
    const target = this.target(name);
    const placeholder = this.placeholder(name, message, launch);
    const dir = await accessibleCwd(launch.cwd);
    const r = await this.runForking([
      // Held before it is lazy, lazy before it runs: a client that comes to the window never starts it.
      ...["set-option", "-w", "-t", target, HOLD_OPTION, "1", ";"],
      ...["set-option", "-w", "-t", target, LAZY_OPTION, name, ";"],
      ...["respawn-pane", "-k", "-t", paneId, "-c", dir, ...envFlags(launch.env), "--", ...commandArgv(placeholder)],
    ]);
    if (r.code !== 0) throw paneError("respawn-pane", r, paneId);
  }

  private placeholder(name: string, message: string, launch: LaunchSpec): string[] {
    return lazyPlaceholderCommand({
      tmuxBin: this.tmuxBin,
      channel: `${TMUX_OPEN_CHANNEL_PREFIX}${name}`,
      message: singleLine(message),
      launch: launch.cmd,
    });
  }

  async capturePane(paneId: string, opts: CaptureOptions = {}): Promise<string> {
    checkPaneId(paneId);
    const args = ["capture-pane", "-p", "-t", paneId];
    if (opts.ansi) args.push("-e");
    const scrollback = Math.max(0, Math.floor(opts.scrollback ?? 0));
    if (scrollback > 0) args.push("-S", String(-scrollback));
    const r = await this.run(args);
    if (r.code !== 0) throw paneError("capture-pane", r, paneId);
    return r.stdout;
  }

  /**
   * The whole scrollback of a pane, twice (one tmux invocation, so both describe the same moment): `joined` with
   * wrapped lines joined (`capture-pane -J`), `rows` one line per screen row; plus the scroll state. Rows are what
   * copy-mode positions count; joined lines are what people search (threads/history.ts maps one to the other).
   */
  async historySnapshot(paneId: string): Promise<HistorySnapshot> {
    checkPaneId(paneId);
    const marker = `__ccx_history_${process.pid}_${Date.now()}__`;
    const r = await this.run([
      ...["capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", paneId, ";"],
      ...["display-message", "-p", marker, ";"],
      ...["capture-pane", "-p", "-S", "-", "-E", "-", "-t", paneId, ";"],
      ...["display-message", "-p", marker, ";"],
      ...["display-message", "-p", "-t", paneId, POSITION_FORMAT],
    ]);
    if (r.code !== 0) throw paneError("capture-pane", r, paneId);
    const parts = r.stdout.split(`${marker}\n`);
    if (parts.length !== 3) throw paneError("capture-pane", { code: 1, stderr: "unexpected output" }, paneId);
    return {
      joined: splitLines(parts[0] as string),
      rows: splitLines(parts[1] as string),
      ...parsePosition(parts[2] as string),
    };
  }

  /** `#{pane_current_path}` of every pane of the session (terminal tab titles). */
  async panePaths(): Promise<Map<string, string>> {
    const r = await this.run([
      "list-panes",
      "-s",
      "-t",
      `=${this.sessionName}`,
      "-F",
      "#{pane_id}\t#{pane_current_path}",
    ]);
    const out = new Map<string, string>();
    if (r.code !== 0) return out;
    for (const line of r.stdout.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab > 0 && PANE_ID.test(line.slice(0, tab))) out.set(line.slice(0, tab), line.slice(tab + 1));
    }
    return out;
  }

  /** Scroll state of a pane (copy mode). */
  async panePosition(paneId: string): Promise<PanePosition> {
    checkPaneId(paneId);
    const r = await this.run(["display-message", "-p", "-t", paneId, POSITION_FORMAT]);
    if (r.code !== 0) throw paneError("display-message", r, paneId);
    return parsePosition(r.stdout);
  }

  /**
   * Drive the pane's copy mode: `live` leaves it, `top` / `pageUp` / `pageDown` move, `offset` puts the view
   * `offset` rows above live (tmux `goto-line`; 0 = live). Copy mode belongs to the pane, so every client showing it
   * scrolls together.
   */
  async scrollPane(
    paneId: string,
    action: { kind: "live" | "top" | "pageUp" | "pageDown" } | { kind: "offset"; offset: number },
  ): Promise<PanePosition> {
    checkPaneId(paneId);
    const now = await this.panePosition(paneId);
    let args: string[] | undefined;
    const enter = ["copy-mode", "-t", paneId, ";"];
    if (action.kind === "live" || (action.kind === "offset" && action.offset <= 0)) {
      if (now.inMode) args = ["send-keys", "-X", "-t", paneId, "cancel"];
    } else if (action.kind === "top") args = [...enter, "send-keys", "-X", "-t", paneId, "history-top"];
    else if (action.kind === "pageUp") args = [...enter, "send-keys", "-X", "-t", paneId, "page-up"];
    else if (action.kind === "pageDown") {
      if (now.inMode) args = ["send-keys", "-X", "-t", paneId, "page-down-and-cancel"];
    } else if (action.kind === "offset") {
      const offset = Math.min(Math.floor(action.offset), now.historySize);
      args = [...enter, "send-keys", "-X", "-t", paneId, "goto-line", String(offset)];
    }
    if (args) {
      const r = await this.run(args);
      if (r.code !== 0) throw paneError("copy-mode", r, paneId);
    }
    return this.panePosition(paneId);
  }

  /**
   * Visible text of several panes in one tmux invocation (perf: one spawn per tick for every working thread). A
   * marker line separates the outputs. Throws when any pane is missing (tmux stops at the first failing command);
   * callers fall back to capturePane per pane.
   */
  async capturePanes(paneIds: readonly string[], opts: { ansi?: boolean } = {}): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (paneIds.length === 0) return out;
    const marker = `__ccx_capture_${process.pid}_${Date.now()}__`;
    const args: string[] = [];
    for (const id of paneIds) {
      checkPaneId(id);
      if (args.length > 0) args.push(";");
      args.push("capture-pane", "-p", ...(opts.ansi ? ["-e"] : []), "-t", id, ";", "display-message", "-p", marker);
    }
    const r = await this.run(args);
    if (r.code !== 0) throw paneError("capture-pane", r, paneIds.join(","));
    const parts = r.stdout.split(`${marker}\n`);
    if (parts.length !== paneIds.length + 1) throw paneError("capture-pane", r, paneIds.join(","));
    paneIds.forEach((id, i) => {
      out.set(id, parts[i] ?? "");
    });
    return out;
  }

  async pasteBracketed(paneId: string, rawText: string, opts: { guard?: () => Promise<boolean> } = {}): Promise<void> {
    checkPaneId(paneId);
    // Control and bidi characters never reach the TUI: an ESC could end the bracketed paste early
    // ("\x1b[201~") and turn the rest into keystrokes that answer a dialog (C22).
    const text = sanitizePaste(rawText);
    if (text.length === 0) return;
    const buffer = `ccx-${randomUUID()}`;
    const load = await this.run(["load-buffer", "-b", buffer, "-"], text);
    if (load.code !== 0) throw paneError("load-buffer", load, paneId);
    // Last check right before delivery (terminal tabs: the thread's claude is still the foreground job).
    if (opts.guard && !(await opts.guard().catch(() => false))) {
      await this.run(["delete-buffer", "-b", buffer]);
      throw new CcxError("conflict", `pane ${paneId} changed before the paste; nothing was typed`);
    }
    // -p: bracketed paste; -d: delete the named buffer afterwards (D25.3). Never send-keys -l (S5).
    const r = await this.run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", paneId]);
    if (r.code !== 0) {
      await this.run(["delete-buffer", "-b", buffer]);
      throw paneError("paste-buffer", r, paneId);
    }
  }

  async sendKeysToPane(paneId: string, keys: readonly string[]): Promise<void> {
    checkPaneId(paneId);
    for (const key of keys) {
      if (!KEY_NAME.test(key)) throw new CcxError("bad_request", `invalid tmux key name "${key}"`);
    }
    if (keys.length === 0) return;
    const r = await this.run([...cancelCopyMode(paneId), "send-keys", "-t", paneId, ...keys]);
    if (r.code !== 0) throw paneError("send-keys", r, paneId);
  }

  /** Pane id → window name, or undefined when the pane is gone. */
  async paneWindow(paneId: string): Promise<string | undefined> {
    checkPaneId(paneId);
    return (await this.listWindows()).find((w) => w.paneId === paneId)?.name;
  }

  // -- TmuxViewSessions -------------------------------------------------------------------------

  async createView(clientId: string, threadName: string): Promise<string> {
    if (!CLIENT_ID.test(clientId)) throw new CcxError("bad_request", `invalid view client id "${clientId}"`);
    checkWindowName(threadName);
    const view = `${TMUX_VIEW_SESSION_PREFIX}${clientId}`;
    await this.ensureSession();
    if (!(await this.listWindows()).some((w) => w.name === threadName && w.managed)) {
      throw new CcxError("not_found", `tmux window "${threadName}" not found`);
    }
    const r = await this.run([
      ...["new-session", "-d", "-t", `=${this.sessionName}`, "-s", view, ";"],
      // The app shows its own tabs: no tmux status bar (raw thread ids) in a view. Session option, so the
      // grouped `ccx` session and the user's own attach keep theirs.
      ...["set-option", "-t", `=${view}:`, "status", "off", ";"],
      // Fires session-window-changed in the view: a lazy window is released by the hook (D32).
      ...["select-window", "-t", `=${view}:=${threadName}`],
    ]);
    if (r.code !== 0) {
      // Never kill a view that existed before this call (another client's).
      if (/duplicate session/i.test(r.stderr)) throw new CcxError("conflict", `view session "${view}" exists`);
      await this.run(["kill-session", "-t", `=${view}`]);
      throw tmuxError("new-session", r, threadName);
    }
    return view;
  }

  async markAttached(view: string): Promise<void> {
    checkView(view);
    // Only after the client attached: set earlier, tmux destroys the unattached view at once (D32).
    const r = await this.run(["set-option", "-t", `=${view}:`, "destroy-unattached", "on"]);
    if (r.code !== 0) throw viewError("set-option", r, view);
  }

  /** Number of clients attached to `view` (0 when it does not exist). */
  async viewClients(view: string): Promise<number> {
    checkView(view);
    const r = await this.run(["list-clients", "-t", `=${view}`, "-F", "#{client_name}"]);
    if (r.code !== 0) return 0;
    return r.stdout.split("\n").filter(Boolean).length;
  }

  /** The tty of the (first) client attached to `view`, e.g. `/dev/ttys012`. */
  async viewClientTty(view: string): Promise<string | undefined> {
    checkView(view);
    const r = await this.run(["list-clients", "-t", `=${view}`, "-F", "#{client_tty}"]);
    if (r.code !== 0) return undefined;
    return r.stdout.split("\n").find(Boolean);
  }

  async selectWindow(view: string, threadName: string): Promise<void> {
    checkView(view);
    checkWindowName(threadName);
    const r = await this.run(["select-window", "-t", `=${view}:=${threadName}`]);
    if (r.code !== 0) throw viewError("select-window", r, view, threadName);
  }

  async killView(view: string): Promise<boolean> {
    checkView(view);
    const r = await this.run(["kill-session", "-t", `=${view}`]);
    return r.code === 0;
  }

  async listViews(): Promise<string[]> {
    const r = await this.run(["list-sessions", "-F", "#{session_name}"]);
    if (r.code !== 0) return [];
    return r.stdout.split("\n").filter((s) => s.startsWith(TMUX_VIEW_SESSION_PREFIX));
  }

  attachArgv(view: string, opts: { ignoreSize?: boolean } = {}): readonly string[] {
    checkView(view);
    return [...this.base, "attach-session", ...(opts.ignoreSize ? ["-f", "ignore-size"] : []), "-t", `=${view}`];
  }

  /** `refresh-client -f [!]ignore-size` for every client of `view` (one per view in practice). */
  async setIgnoreSize(view: string, ignore: boolean): Promise<void> {
    checkView(view);
    const r = await this.run(["list-clients", "-t", `=${view}`, "-F", "#{client_name}"]);
    if (r.code !== 0) throw viewError("list-clients", r, view);
    for (const name of r.stdout.split("\n").filter(Boolean)) {
      const f = await this.run(["refresh-client", "-t", name, "-f", ignore ? "ignore-size" : "!ignore-size"]);
      if (f.code !== 0) throw viewError("refresh-client", f, view);
    }
  }

  async setLineScroll(view: string): Promise<void> {
    checkView(view);
    const r = await this.run(["set-option", "-t", `=${view}:`, LINE_SCROLL_OPTION, "1"]);
    if (r.code !== 0) throw viewError("set-option", r, view);
  }

  /** Environment for an attach client (D31): no TMUX (not nested), xterm-256color. */
  attachEnv(): Record<string, string> {
    return { ...this.clientEnv, TERM: "xterm-256color" };
  }
}

/** A pane's whole scrollback (historySnapshot). */
export interface HistorySnapshot extends PanePosition {
  /** Logical lines, wrapped rows joined (`capture-pane -J`), oldest first. */
  joined: string[];
  /** One entry per screen row (history rows, then the visible ones), oldest first. */
  rows: string[];
}

export interface PanePosition {
  historySize: number;
  paneHeight: number;
  paneWidth: number;
  /** Rows above live the view shows (copy mode); 0 = live. */
  offset: number;
  inMode: boolean;
}

const POSITION_FORMAT =
  "#{history_size} #{pane_height} #{pane_width} #{?scroll_position,#{scroll_position},0} #{pane_in_mode}";

function parsePosition(out: string): PanePosition {
  const [h, ph, pw, off, mode] = out
    .trim()
    .split(/\s+/)
    .map((n) => Number(n));
  return {
    historySize: h || 0,
    paneHeight: ph || 0,
    paneWidth: pw || 0,
    offset: off || 0,
    inMode: mode === 1,
  };
}

/** capture-pane output → lines (its final newline is not an extra empty line). */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function checkPaneId(paneId: string): void {
  if (!PANE_ID.test(paneId)) throw new CcxError("bad_request", `invalid tmux pane id "${paneId}"`);
}

function checkView(view: string): void {
  if (!view.startsWith(TMUX_VIEW_SESSION_PREFIX) || !CLIENT_ID.test(view.slice(TMUX_VIEW_SESSION_PREFIX.length))) {
    throw new CcxError("bad_request", `invalid view session "${view}"`);
  }
}

function paneError(op: string, r: { code: number; stderr: string }, paneId: string): CcxError {
  const msg = r.stderr.trim() || `exit ${r.code}`;
  if (/can't find (pane|window|session)|no server running|no such file/i.test(msg)) {
    return new CcxError("not_found", `tmux pane "${paneId}" not found`);
  }
  return ptyExhausted(msg) ?? new CcxError("internal", `tmux ${op} failed: ${msg}`);
}

function viewError(op: string, r: { code: number; stderr: string }, view: string, window?: string): CcxError {
  const msg = r.stderr.trim() || `exit ${r.code}`;
  if (/can't find (pane|window|session)|no server running|no such file/i.test(msg)) {
    return new CcxError("not_found", window ? `tmux window "${window}" not found in ${view}` : `${view} not found`);
  }
  return ptyExhausted(msg) ?? new CcxError("internal", `tmux ${op} failed: ${msg}`);
}
