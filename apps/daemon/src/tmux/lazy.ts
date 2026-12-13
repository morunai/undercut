/**
 * Lazy placeholder (`ccx-lazy`, ADR 0001 D29.2, tmux-io §5.5): the command a recovered window runs instead of
 * claude. It prints one dim line, blocks in `tmux wait-for ccx-open-<thread>` (no claude process, ~0 CPU), then
 * clears the window's lazy mark and `exec`s the launch command (which carries `env … CCX_THREAD_ID=… claude`,
 * D27) in the same pane. Released by TmuxServer.release() or the window-switch/attach hooks, exactly once.
 *
 * Everything variable is passed as positional parameters ("$1"…), never spliced into the script.
 */
import { CcxError } from "../errors";

export interface LazyPlaceholderOptions {
  /** Absolute tmux binary; inside the pane $TMUX points it at the right server. */
  tmuxBin: string;
  /** `ccx-open-<thread>` (TMUX_OPEN_CHANNEL_PREFIX). */
  channel: string;
  /** One line shown while waiting (control characters already removed). */
  message: string;
  /** LaunchSpec.cmd: what to exec once released. */
  launch: readonly string[];
}

/** argv[0] shown by ps for a placeholder (`$0` of the script). */
export const LAZY_PROCESS_NAME = "ccx-lazy";

const SCRIPT = [
  't="$1"; ch="$2"; msg="$3"; shift 3',
  "printf '\\033[2mccx · %s\\033[0m\\n' \"$msg\"",
  // Clears the mark even when the signal came from elsewhere (direct wait-for -S): no stale latch later.
  'unmark() { "$t" set-option -w -q -u -t "$TMUX_PANE" @ccx_lazy 2>/dev/null; }',
  'if "$t" wait-for "$ch"; then unmark; exec "$@"; fi',
  "unmark",
  "printf 'ccx: lost the tmux server while waiting\\n' >&2",
  "exit 1",
].join("\n");

/** argv for the placeholder (exec'd through the adapter's argv-preserving wrapper). */
export function lazyPlaceholderCommand(opts: LazyPlaceholderOptions): string[] {
  if (opts.launch.length === 0 || !opts.launch[0]) throw new CcxError("bad_request", "empty launch command");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(opts.channel)) throw new CcxError("bad_request", "invalid wait-for channel");
  return ["/bin/sh", "-c", SCRIPT, LAZY_PROCESS_NAME, opts.tmuxBin, opts.channel, opts.message, ...opts.launch];
}
