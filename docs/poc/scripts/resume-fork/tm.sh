#!/bin/sh
# tm.sh: helpers to drive claude TUI on a PRIVATE tmux socket.
#   tm.sh start                      -> start private server (clean env) with session "poc"
#   tm.sh win NAME DIR [K=V ...] -- cmd...   -> new window NAME in DIR with env K=V running cmd
#   tm.sh cap NAME                   -> capture pane text
#   tm.sh wait NAME REGEX [SECS]     -> poll capture until REGEX matches (default 60s); exit 1 on timeout
#   tm.sh keys NAME keys...          -> send-keys
#   tm.sh type NAME "text"           -> send literal text then Enter
#   tm.sh kill                       -> kill private server
SOCK="${CCXPOC_SOCK:-ccxpoc-rf}"
DIR0=$(cd "$(dirname "$0")" && pwd)
T="tmux -L $SOCK"
cmd=$1; shift
case "$cmd" in
  start) "$DIR0/cleanenv.sh" tmux -L "$SOCK" -f /dev/null new-session -d -s poc -x 220 -y 50 -n idle ;;
  win)
    name=$1; dir=$2; shift 2; envs=""
    while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs="$envs -e $1"; shift; done
    shift
    $T new-window -d -t poc -n "$name" -c "$dir" $envs "$@" ;;
  cap) $T capture-pane -p -t "poc:$1" ;;
  wait)
    name=$1; re=$2; secs=${3:-60}; i=0
    while [ $i -lt $((secs*2)) ]; do
      if $T capture-pane -p -t "poc:$name" 2>/dev/null | grep -Eq "$re"; then exit 0; fi
      perl -e 'select(undef,undef,undef,0.5)'; i=$((i+1))
    done; echo "TIMEOUT waiting for /$re/ in $name" >&2; exit 1 ;;
  keys) name=$1; shift; $T send-keys -t "poc:$name" "$@" ;;
  type) $T send-keys -t "poc:$1" -l "$2"; perl -e 'select(undef,undef,undef,0.3)'; $T send-keys -t "poc:$1" Enter ;;
  pid) $T display-message -p -t "poc:$1" '#{pane_pid}' ;;
  kill) $T kill-server ;;
esac
