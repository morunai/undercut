/** The two things the daemon reads from Codex's screen, both before it types there. */
import { stripAnsi } from "../tmux/screen";

const inputBox = (capture: string): string | undefined =>
  capture.split("\n").findLast((line) => /^[›!](?: |$)/.test(stripAnsi(line)));

/** A terminal that has just started drops what is typed before its input box is drawn. */
export const codexTakesText = (capture: string): boolean => inputBox(capture) !== undefined;

/**
 * Whether there is text in Codex's input box: the last line that begins with its sign (`!` in shell mode). What the empty
 * box suggests is dimmed. A screen without a box is no draft.
 */
export function codexDraft(capture: string): boolean {
  const box = inputBox(capture);
  if (box === undefined) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the escape of a colour is the point.
  const text = box.replace(/^(?:\x1b\[[\d;]*m)*[›!]/, "");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the same.
  return stripAnsi(text).trim() !== "" && !/^(?:\x1b\[[\d;]*m|\s)*\x1b\[(?:\d+;)*2m/.test(text);
}

/**
 * Whether Codex asks "Implement this plan?" under a finished plan. Its server knows nothing of that question. Below it
 * are only its answers; with the box gone, the rules of the input box are there again.
 */
export function codexPlanBox(capture: string): boolean {
  const lines = capture.split("\n").map((line) => stripAnsi(line).trim());
  const below = lines.slice(lines.lastIndexOf("Implement this plan?") + 1);
  return (
    below.length < lines.length &&
    below.some((line) => /^(?:› )?1\. Yes/.test(line)) &&
    !below.some((line) => line.startsWith("────"))
  );
}
