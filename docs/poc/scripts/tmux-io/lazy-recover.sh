#!/bin/bash
# lazy-recover.sh <tid>=<session-id> ...  -- simulate recovery after the tmux server died:
# recreate session `ccx` + one lazy window per thread, install hooks that release a window when it is viewed,
# and show that no claude process was started.
. "$(dirname "$0")/common.sh"
tmx has-session -t ccx 2>/dev/null || "$HERE/start-server.sh"
tmx set-option -g remain-on-exit on
tmx set-hook -g pane-died "run-shell 'echo \"\$(date +%T) pane-died window=#{window_name} pane=#{pane_id} status=#{pane_dead_status}\" >> $S/logs/tmux-events.log'"
# Release a lazy window when a client looks at it: on window switch, and on attach (current window).
# NOTE: session-window-changed also fires for a plain `select-window` with NO client attached.
tmx set-hook -g session-window-changed "run-shell 'echo \"\$(date +%T) hook session-window-changed session=#{session_name} window=#{window_name}\" >> $S/logs/tmux-events.log; tmux -L $SOCK wait-for -S ccx-open-#{window_name}'"
tmx set-hook -g client-attached "run-shell 'echo \"\$(date +%T) hook client-attached session=#{session_name} window=#{window_name}\" >> $S/logs/tmux-events.log; tmux -L $SOCK wait-for -S ccx-open-#{window_name}'"
for pair in "$@"; do tid="${pair%%=*}"; sid="${pair#*=}"
  tmx new-window -d -t ccx -n "$tid" -c "$S/repo" "$HERE/lazy-window.sh $tid $sid"; done
nap 1.5
tmx list-windows -t ccx -F '#{window_index}:#{window_name} pane_pid=#{pane_pid} cmd=#{pane_current_command}'
SP=$(tmx display -p '#{pid}')
echo "claude processes under tmux server $SP: $(for pp in $(pgrep -P "$SP"); do pgrep -P "$pp"; echo "$pp"; done | xargs -I{} ps -p {} -o command= 2>/dev/null | grep -c '^claude')"
echo "open one explicitly:  tmux -L $SOCK wait-for -S ccx-open-<tid>"
