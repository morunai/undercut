/**
 * ScreenInspector (D25.2, D30): what the claude TUI shows right now, from `capture-pane -e`.
 *
 * Markers observed on 2.1.346 (tmux-io §3.4, resume-fork §3.3):
 * - trust dialog: `Yes, I trust this folder`, `Quick safety check`, `trust this folder`
 * - permission / other dialogs: `Do you want to proceed?`, `tab to amend`, `esc to cancel`,
 *   `Send or clear your message to answer` (type-ahead over a dialog), `Enter to confirm`
 * - busy: `esc to interrupt` in the footer or in the working line just above the input box (nowhere else: a chat can
 *   mention it). The footer hides it while the box has text. The box is empty, or shows
 *   `Press up to edit queued messages`: a paste would be queued mid-turn
 * - idle: the last line starting with `❯` is the input box; it is empty when ready. An empty box may show a
 *   dimmed suggestion, which Enter does not submit: dim (SGR 2) text is ignored. Anything else after `❯`
 *   is user type-ahead (`input_pending`).
 * With the input box on screen its frame settles it: no dialog is open unless the hint above the box says so
 * (`Send or clear your message to answer`), whatever the chat above quotes.
 * - a slash command's panel (2.1.356) takes the place of the input box, below a rule of `▔`, its name first. So does a
 *   finished plan: only the names in PANELS count. Permissions, questions and the trust question have a `─` rule.
 * - the agents a conversation has are listed under the footer (`⏺ main`, `◯ general-purpose  Fix the tests`): `⏺` is the
 *   one the box talks to, `❯` the row the arrow keys are on. That `❯` is not the input box; see `agentList`.
 * Anything not recognised is `unknown`; callers treat every state except `ready` as "do not paste".
 */
import type { CaptureOptions, ScreenInspector, ScreenState } from "../interfaces";

const TRUST = /trust this folder|Quick safety check/i;
const DIALOG =
  /Do you want to proceed\?|tab to amend|esc to cancel|Send or clear your message to answer|Enter to confirm/i;
/** A dialog with text typed before it opened: the box stays below it. */
const DIALOG_OVER_BOX = /Send or clear your message to answer/i;
/** Narrow panes cut the footer: `esc to interrupt…`, `esc to…`. */
export const BUSY = /esc to(?: interrupt|(?: i\w*)?\s*…)/i;
/** The input box's top or bottom border; a named session has its name in it (`──── Fix login ─`). */
export const BOX_RULE = /^\s*[─━]{3,}/;
const PROMPT = "❯";
/** Claude Code draws its notices over it: `▔▔▔ ctrl+y to paste deleted text ▔`, ` Set model to … ▔`. */
const PANEL_RULE = /^(?:▔{20,}|▔* \S.* ▔+)$/;
/**
 * Panels that Esc closes without a decision, an answer or a running action lost. Not: `Ready to code?` (a plan),
 * `Login`, `Add directory to workspace` (a form), an IDE extension being installed, a panel's own sub-pages.
 */
const PANELS =
  /^ {2}(?:(?:Settings|Help|Permissions|Plugins) {2,}\S.*|Select model|Theme|Effort|MCP servers|Hooks|Memory|Resume session|Rewind|Skills|Background|Export conversation|Changelog|↯ Fast mode|\/btw .*)$/;
/** The empty box while prompts wait. Under the cursor its first letter is not dim. */
const QUEUE_HINT = /^Press up to edit queued/;
const QUEUED = /⎿\s+Queued\b/;
/** A row of the list of agents: where the keys are, and `⏺` for the one on screen. `├ ◯`: an agent of the agent above. */
const AGENT_ROW = /^ *(❯ +)?(?:[├└│─]+ *)*([⏺●◯○]) +(\S.*)$/;
/** Non-empty lines above the input box where the working line is (borders and hints included). */
const NEAR = 6;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are the input.
const CSI = /\x1b\[([0-9;:?]*)([@-~])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are the input.
const OTHER_ESC = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Plain text of a capture (all escape sequences removed). */
export function stripAnsi(text: string): string {
  return text.replace(OTHER_ESC, "").replace(CSI, "");
}

/** Visible, non-dim text of one captured line (SGR 2 = dim/faint; 22 or 0 end it). */
export function nonDimText(line: string): string {
  let out = "";
  let dim = false;
  let last = 0;
  const cleaned = line.replace(OTHER_ESC, "");
  for (const m of cleaned.matchAll(CSI)) {
    if (!dim) out += cleaned.slice(last, m.index);
    last = (m.index ?? 0) + m[0].length;
    if (m[2] !== "m") continue;
    const params = (m[1] ?? "").split(/[;:]/);
    for (let i = 0; i < params.length; i++) {
      const p = params[i] === "" ? 0 : Number(params[i]);
      if (p === 0 || p === 22) dim = false;
      else if (p === 2) dim = true;
      else if (p === 38 || p === 48 || p === 58) i += params[i + 1] === "5" ? 2 : params[i + 1] === "2" ? 4 : 0;
    }
  }
  if (!dim) out += cleaned.slice(last);
  return out;
}

/** Classify one capture (with or without ANSI escapes). */
export function classifyScreen(capture: string): ScreenState {
  const plain = stripAnsi(capture);
  const lines = capture.split("\n");
  const panel = openPanel(plain.split("\n"));
  if (panel !== undefined && PANELS.test(panel)) return "panel";
  if (!boxOnly(plain.split("\n"))) {
    if (TRUST.test(plain)) return "trust";
    if (DIALOG.test(plain)) return "dialog";
  }
  if (panel !== undefined) return "unknown"; // a `❯` there is a choice, not the input box
  const listed = agentRows(plain.split("\n"))?.at ?? lines.length;
  for (let i = listed - 1; i >= 0; i--) {
    const raw = lines[i] ?? "";
    const text = stripAnsi(raw).replace(/^[\s│┃|]+/, "");
    if (!text.startsWith(PROMPT)) continue;
    const busy = BUSY.test(stripAnsi(lines.slice(i + 1).join("\n"))) || BUSY.test(linesAbove(lines, i));
    if (QUEUE_HINT.test(text.slice(PROMPT.length).trim())) return busy ? "busy" : "ready";
    const visible = nonDimText(raw);
    const at = visible.indexOf(PROMPT);
    const rest = (at < 0 ? "" : visible.slice(at + PROMPT.length)).replace(/[│┃|]\s*$/, "");
    return rest.replace(/[\s ]+/g, "") === "" ? (busy ? "busy" : "ready") : "input_pending";
  }
  return "unknown";
}

export interface AgentList {
  /** Whom the input box talks to, and Esc stops. */
  shown: "main" | "agent";
  /** The row the arrow keys are on; undefined when they are in the input box. */
  at?: "main" | "agent";
}

/** The list of agents under the input box; undefined when there is none. Its first row is always `main`. */
export function agentList(capture: string): AgentList | undefined {
  const rows = agentRows(stripAnsi(capture).split("\n"))?.rows;
  if (!rows) return undefined;
  const at = rows.findIndex((r) => r.selected);
  return {
    shown: rows[0]?.shown ? "main" : "agent",
    ...(at < 0 ? {} : { at: at === 0 ? ("main" as const) : ("agent" as const) }),
  };
}

/** Whose view it is: the name in the input box's top border, which stays while the list tells what the agent does now. */
export function boxTitle(capture: string): string | undefined {
  const rules = stripAnsi(capture)
    .split("\n")
    .filter((l) => BOX_RULE.test(l));
  return /^\s*[─━]{3,}\s+(\S.*?)\s+[─━]+\s*$/.exec(rules.at(-2) ?? "")?.[1];
}

function agentRows(lines: readonly string[]) {
  const rule = lines.findLastIndex((l) => BOX_RULE.test(l));
  if (rule < 0) return undefined;
  const row = (l: string | undefined) => {
    const [, selected, mark, name = ""] = AGENT_ROW.exec(l ?? "") ?? [];
    return mark === undefined ? undefined : { selected: selected !== undefined, shown: /[⏺●]/.test(mark), name };
  };
  // A status line of the user's stands above it, and can begin with a dot too.
  const at = lines.findLastIndex((l, i) => i > rule && /^main(?: {2,}\S.*| *)$/.test(row(l)?.name ?? ""));
  if (at < 0 || !row(lines[at + 1])) return undefined;
  const rows = lines.slice(at).flatMap((l) => row(l) ?? []);
  return { at, rows };
}

/** The first line of the panel in place of the input box; undefined when none is open. */
function openPanel(lines: readonly string[]): string | undefined {
  const at = lines.findLastIndex((l) => PANEL_RULE.test(l.trimEnd()));
  const below = lines.slice(at + 1);
  // The input box, a permission or a question begins with a rule from edge to edge.
  if (at < 0 || below.some((l) => /^[─━]{20,}/.test(l))) return undefined;
  return below.find((l) => l.trim() !== "")?.trimEnd() ?? "";
}

export interface ModelPicker {
  /** The selected row: its number, its label (cut in a narrow pane), whether it is the model in use. */
  row: number;
  label: string;
  current: boolean;
  /** Effort shown for it; undefined when it has none. */
  effort?: string;
}

/** Claude Code's /model picker (2.1.356), any width; undefined when that is not what is open. */
export function modelPicker(capture: string): ModelPicker | undefined {
  const lines = stripAnsi(capture).split("\n");
  if (openPanel(lines) !== "  Select model") return undefined;
  const open = lines.slice(lines.findLastIndex((l) => PANEL_RULE.test(l.trimEnd()))).join("\n");
  // From ten models on, `1.` gets a second space to line up with `10.`.
  const [, row, label, current] = /^ {2}❯ (\d+)\. {1,2}(\S.*?)(?:( +✔.*)| {2,}.*)?$/m.exec(open) ?? [];
  if (row === undefined || label === undefined) return undefined;
  const effort = /^ {2}\S (\w+) effort\b/m.exec(open)?.[1]?.toLowerCase();
  return { row: Number(row), label, current: current !== undefined, ...(effort ? { effort } : {}) };
}

/** Claude Code asks whether to switch, "Yes" selected: why it asks. */
export function modelSwitchQuestion(capture: string): string | undefined {
  const lines = stripAnsi(capture).split("\n");
  if (openPanel(lines) !== "  Switch model?") return undefined;
  const open = lines.slice(lines.findLastIndex((l) => PANEL_RULE.test(l.trimEnd())) + 2);
  const yes = open.findIndex((l) => /^ {2}❯ 1\. Yes, switch to /.test(l));
  if (yes < 0) return undefined;
  const paragraphs = open.slice(0, yes).map((l) => l.trim());
  return paragraphs
    .join("\n")
    .trim()
    .replace(/\n{2,}/g, ". ")
    .replaceAll("\n", " ");
}

/** What covers the input box, by its own first line: `Login`, `Bash command`, `Ask · Colour`. */
export function openTitle(capture: string): string {
  const lines = stripAnsi(capture).split("\n");
  const at = lines.findLastIndex((l) => /^[▔─━]{20,}/.test(l));
  const title = (at < 0 ? undefined : lines.slice(at + 1).find((l) => l.trim() !== ""))?.trim() ?? "";
  return title.split(/ {2,}/)[0]?.slice(0, 60) ?? "";
}

/** The input box is on screen, between its two borders, and no dialog waits above it. */
function boxOnly(lines: readonly string[]): boolean {
  const at = lines.findLastIndex((l) => l.trimStart().startsWith(PROMPT));
  if (at < 1 || !BOX_RULE.test(lines[at - 1] ?? "")) return false;
  return lines.slice(at + 1).some((l) => BOX_RULE.test(l)) && !DIALOG_OVER_BOX.test(linesAbove(lines, at));
}

/** Whether Claude Code keeps a draft aside (ctrl+s): the hint right above the input box ends with it. */
export function showsStash(capture: string): boolean {
  const lines = stripAnsi(capture).split("\n");
  const at = lines.findLastIndex((l) => l.trimStart().startsWith(PROMPT));
  const above = lines.slice(0, Math.max(0, at)).filter((l) => l.trim() !== "" && !BOX_RULE.test(l));
  return /\bdraft stashed\s*$/.test(above.at(-1) ?? "");
}

/** The first line of the text in the input box. */
export function boxText(capture: string): string {
  const line =
    capture.split("\n").findLast((l) =>
      stripAnsi(l)
        .replace(/^[\s│┃|]+/, "")
        .startsWith(PROMPT),
    ) ?? "";
  return nonDimText(line)
    .replace(/^[\s│┃|]*❯/, "")
    .replace(/[│┃|]\s*$/, "")
    .replace(/[\s ]+/g, " ")
    .trim();
}

/** Whether Claude Code shows prompts waiting in its queue. */
export function showsQueue(capture: string): boolean {
  const lines = stripAnsi(capture).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = (lines[i] ?? "").replace(/^[\s│┃|]+/, "");
    if (!text.startsWith(PROMPT)) continue;
    return QUEUE_HINT.test(text.slice(PROMPT.length).trim()) || QUEUED.test(linesAbove(lines, i));
  }
  return false;
}

function linesAbove(lines: readonly string[], at: number): string {
  return lines
    .slice(0, at)
    .map(stripAnsi)
    .filter((l) => l.trim() !== "")
    .slice(-NEAR)
    .join("\n");
}

/** ScreenInspector over capture-pane by pane id (TmuxServerControl.capturePane). */
export function createScreenInspector(tmux: {
  capturePane(paneId: string, opts?: CaptureOptions): Promise<string>;
}): ScreenInspector {
  return {
    async inspect(paneId: string): Promise<ScreenState> {
      return classifyScreen(await tmux.capturePane(paneId, { ansi: true }));
    },
  };
}
