#!/bin/bash
# remain-on-exit + respawn-pane env test (no claude needed): window env from `new-window -e` is NOT carried over
# to `respawn-pane` unless -e is given again.
. "$(dirname "$0")/common.sh"
O="$S/logs/respawn-env.txt"; : > "$O"
tmx set-option -g remain-on-exit on
tmx kill-window -t ccx:w1 2>/dev/null
tmx new-window -d -t ccx -n w1 -e CCX_THREAD_ID=w1 "echo \"new-window -e: CCX_THREAD_ID=\${CCX_THREAD_ID-<unset>}\" >> $O; exit 3"
nap 0.8; tmx list-panes -t ccx:w1 -F 'after exit: dead=#{pane_dead} status=#{pane_dead_status}' >> "$O"
tmx respawn-pane -t ccx:w1 "echo \"respawn-pane (no -e): CCX_THREAD_ID=\${CCX_THREAD_ID-<unset>}\" >> $O"; nap 0.8
tmx respawn-pane -t ccx:w1 -e CCX_THREAD_ID=w1 "echo \"respawn-pane -e: CCX_THREAD_ID=\${CCX_THREAD_ID-<unset>}\" >> $O"; nap 0.8
echo "respawn-pane on a live pane without -k:"; tmx respawn-pane -t ccx:home true; echo "rc=$?"
cat "$O"
