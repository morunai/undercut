/**
 * Text that reaches the claude TUI through tmux (C22, D25, S5). On top of src/text.ts's control-character
 * filter, Unicode bidi overrides and isolates are dropped (they can disguise what the TUI shows).
 */
import { CcxError } from "../errors";
import { stripControl } from "../text";

const BIDI = /[\u202a-\u202e\u2066-\u2069]/g;

/** Paste payload: no C0/C1 controls except tab/newline/CR, no bidi overrides. */
export function sanitizePaste(text: string): string {
  return stripControl(text).replace(BIDI, "");
}

export interface PromptTextOptions {
  /**
   * Q10 / D26: the sender deliberately wants a slash command (`/…`) or bash-mode line (`!…`). Without it a
   * leading `/` gets a space (VERIFIED: then a normal prompt) and a leading `!` is refused (a space before `!`
   * is UNVERIFIED to disable bash mode).
   */
  asCommand?: boolean;
}

/**
 * Prompt text for the TUI (paste or claude's positional argument): sanitized (C22), Q10 prefix rules.
 * Throws CcxError("bad_request") for an empty prompt or an unflagged leading `!`.
 */
export function promptText(raw: string, opts: PromptTextOptions = {}): string {
  const text = sanitizePaste(raw);
  if (text.trim() === "") throw new CcxError("bad_request", "prompt is empty");
  if (opts.asCommand) return text;
  if (text.trimStart().startsWith("!")) {
    throw new CcxError("bad_request", "prompt starts with '!' (runs a shell command); send it with asCommand");
  }
  return text.startsWith("/") ? ` ${text}` : text;
}
