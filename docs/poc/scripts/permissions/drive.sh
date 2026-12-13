#!/bin/sh
# Tiny tmux driver on a PRIVATE socket. Usage:
#   drive.sh start <name> <cwd> <claude args...>   start claude in a new window (clean env)
#   drive.sh cap <name>                           print the visible pane
#   drive.sh keys <name> <tmux keys...>           send raw keys (e.g. Enter, Escape, 1)
#   drive.sh type <name> <text>                   type literal text then Enter
#   drive.sh waitfor <name> <regex> <timeout-s>   poll pane until regex matches (exit 1 on timeout)
#   drive.sh kill                                 kill the private tmux server
SOCK="${CCXPOC_SOCK:-ccxpoc-pm}"
T="tmux -L $SOCK"
cmd="$1"; shift
case "$cmd" in
  start)
    name="$1"; cwd="$2"; shift 2
    if ! $T has-session -t poc 2>/dev/null; then
      env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" PATH="$PATH" TERM=xterm-256color LANG=en_US.UTF-8 SHELL=/bin/sh \
        tmux -L "$SOCK" new-session -d -s poc -n init -x 160 -y 50 "sleep 100000"
    fi
    # shell-quote args
    q=""; for a in "$@"; do q="$q '$(printf %s "$a" | sed "s/'/'\\\\''/g")'"; done
    $T new-window -d -t poc -n "$name" -c "$cwd" "exec claude$q"
    $T set-option -t "poc:$name" remain-on-exit on >/dev/null 2>&1
    $T list-panes -t "poc:$name" -F '#{pane_pid}'
    ;;
  cap) $T capture-pane -p -t "poc:$1" ;;
  keys) n="$1"; shift; $T send-keys -t "poc:$n" "$@" ;;
  type) n="$1"; shift; $T send-keys -t "poc:$n" -l "$*"; perl -e 'select(undef,undef,undef,0.3)'; $T send-keys -t "poc:$n" Enter ;;
  waitfor)
    n="$1"; re="$2"; to="$3"; end=$(( $(date +%s) + to ))
    while [ "$(date +%s)" -lt "$end" ]; do
      if $T capture-pane -p -t "poc:$n" | grep -E -q -- "$re"; then exit 0; fi
      perl -e 'select(undef,undef,undef,0.3)'
    done
    exit 1 ;;
  kill) $T kill-server ;;
  *) echo "unknown $cmd" >&2; exit 2 ;;
esac
