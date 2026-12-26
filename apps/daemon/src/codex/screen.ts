/** The one thing the daemon reads from Codex's screen, before it types a command there. */
import { stripAnsi } from "../tmux/screen";

/**
 * Whether there is text in Codex's input box: the last line that begins with its sign (`!` in shell mode). What the empty
 * box suggests is dimmed. A screen without a box is no draft.
 */
export function codexDraft(capture: string): boolean {
  const box = capture.split("\n").findLast((line) => /^[›!](?: |$)/.test(stripAnsi(line)));
  if (box === undefined) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape of a colour is the point.
  const text = box.replace(/^(?:\x1b\[[\d;]*m)*[›!]/, "");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the same.
  return stripAnsi(text).trim() !== "" && !/^(?:\x1b\[[\d;]*m|\s)*\x1b\[(?:\d+;)*2m/.test(text);
}
