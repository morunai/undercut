/**
 * TmuxAdapter (src/interfaces.ts). OWNER: tmux work stream.
 *
 * Implemented in ./adapter.ts. Notes beyond the interface:
 * - Window names must match /^[A-Za-z0-9_-]{1,64}$/ (not all digits); cwd must be an existing
 *   absolute directory; env keys must be shell identifiers. Violations throw CcxError("bad_request").
 * - cmd is wrapped in a fixed `/bin/sh -c` prelude that execs it verbatim, because tmux splits its
 *   argv at any argument ending in ";" (command injection) and sh -c's a single-argument command.
 *   Env values ending in ";" and cwds ending in ";" are rejected for the same reason.
 * - `#` in cwd is escaped as `##` (tmux format-expands -c; `#(...)` would run a shell command).
 * - paste waits submitDelayMs (default 300) between the bracketed paste and Enter.
 *
 * Contract:
 * - Factory: `createTmux(opts: TmuxOptions): TmuxAdapter`. Every tmux invocation passes `-L <socket>`
 *   when opts.socket is set; production leaves it unset (default server, session "ccx") so the user can
 *   `tmux attach -t ccx`.
 * - Targets are `=<session>:<window>` (exact match). Windows: remain-on-exit on, automatic-rename off.
 * - newWindow/respawn exec argv directly (no shell) and pass env with `-e KEY=VALUE`.
 * - paste uses load-buffer from stdin + paste-buffer -p -d (bracketed), then send-keys Enter.
 * - Tests MUST use a private socket (process.env.CCX_TMUX_SOCKET, set by test/setup.ts) and never
 *   touch the default server.
 */

export {
  type CaptureOptions,
  type Env,
  TMUX_PLACEHOLDER_WINDOW,
  type TmuxAdapter,
  type TmuxOptions,
  type TmuxWindowInfo,
} from "../interfaces";
export { type CreateTmuxOptions, createTmux } from "./adapter";
