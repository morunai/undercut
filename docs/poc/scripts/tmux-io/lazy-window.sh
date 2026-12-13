#!/bin/bash
# lazy-window.sh <thread-id> <session-id>  -- placeholder for a recovered thread window (SPEC §4.6).
# Blocks in `tmux wait-for ccx-open-<thread-id>` (no claude process, ~0 CPU) until the daemon or a tmux hook
# signals it, then execs `claude --resume <session-id>` in the SAME pane WITH the thread env.
# Run it as the window command:  tmux new-window -d -t ccx -n <tid> "lazy-window.sh <tid> <sid>"
. "$(dirname "$0")/common.sh"
tid="$1"; sid="$2"
printf '\033[2mccx · thread %s · session %s\nwaiting for tab to open…\033[0m\n' "$tid" "$sid"
echo "$(date +%T) lazy-wait $tid" >> "$S/logs/tmux-events.log"
tmux wait-for "ccx-open-$tid"          # no -L needed: $TMUX in the pane points at the same private server
echo "$(date +%T) lazy-start $tid" >> "$S/logs/tmux-events.log"
exec env CCX_THREAD_ID="$tid" CCX_DAEMON_URL="http://127.0.0.1:0" \
  claude --model haiku --settings "$S/ccx-settings.json" --mcp-config "$S/mcp.json" --resume "$sid"
