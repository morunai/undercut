/**
 * Text hygiene for user/Claude-supplied strings that end up in a terminal (SPEC §0.2: the real TUI).
 * C0 controls (except tab/newline/CR), DEL and C1 controls can carry escape sequences: pasted into
 * claude they could end a bracketed paste early ("\x1b[201~") and inject keystrokes; printed by the
 * CLI they could rewrite the user's terminal.
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_EXCEPT_WS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Multi-line text (prompts): drops control characters except \t, \n and \r. */
export function stripControl(text: string): string {
  return text.replace(CONTROL_EXCEPT_WS, "");
}

/** Single-line labels (titles, notes, names): every control character/newline run becomes one space. */
export function singleLine(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(CONTROL_ALL, " ")
    .trim();
}

/**
 * Terminal-safe output line: control characters other than \t and \n are shown as `\u00XX`.
 * In JSON output they can only occur inside strings (JSON.stringify escapes C0 itself), where the
 * escape spells the same value, so JSON lines stay valid and lossless.
 */
export function printable(line: string): string {
  return line
    .replace(CONTROL_EXCEPT_WS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/\r/g, "\\r");
}
