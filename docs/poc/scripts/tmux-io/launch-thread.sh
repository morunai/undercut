#!/bin/bash
# launch-thread.sh <thread-id> [mode] [extra claude args...]
# mode: e   -> tmux new-window -e CCX_THREAD_ID=... (env set by tmux)      [default]
#       env -> new-window "env CCX_THREAD_ID=... claude ..." (env wrapper)
. "$(dirname "$0")/common.sh"
tid="$1"; mode="${2:-e}"; shift 2 2>/dev/null
CL="claude --model haiku --settings $S/ccx-settings.json --mcp-config $S/mcp.json $*"
if [ "$mode" = env ]; then tmx new-window -d -t ccx -n "$tid" -c "$S/repo" "env CCX_THREAD_ID=$tid CCX_DAEMON_URL=http://127.0.0.1:0 $CL"
else tmx new-window -d -t ccx -n "$tid" -e CCX_THREAD_ID="$tid" -e CCX_DAEMON_URL=http://127.0.0.1:0 -c "$S/repo" "$CL"; fi
"$HERE/waitfor.sh" "ccx:$tid" 'trust this folder|mode on' 40
if tmx capture-pane -p -t "ccx:$tid" | grep -q 'trust this folder'; then   # first run in a new folder: accept trust dialog
  tmx send-keys -t "ccx:$tid" Down; nap 0.4; tmx send-keys -t "ccx:$tid" Enter; "$HERE/waitfor.sh" "ccx:$tid" 'mode on' 40
fi
tmx list-panes -t "ccx:$tid" -F '#{pane_pid}' | tee -a "$S/my-claude-pids.txt"
