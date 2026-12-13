#!/bin/bash
# Start the private tmux server with a CLEAN environment (no CLAUDE*/ORCA*/TMUX vars leak into panes),
# one session `ccx` with a `home` window. Records the server pid in $S/tmux-server.pid.
. "$(dirname "$0")/common.sh"
mkdir -p "$S/repo" "$S/logs"
[ -d "$S/repo/.git" ] || (cd "$S/repo" && git init -q && echo "# poc" > README.md && git add . && git -c user.email=poc@example.invalid -c user.name=poc commit -qm init)
CLEANPATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh PATH="$CLEANPATH" TERM=xterm-256color LANG=en_US.UTF-8 TMPDIR="$TMPDIR" \
  tmux -L "$SOCK" new-session -d -s ccx -n home -x 200 -y 50 -c "$S/repo"
tmx set-option -g focus-events on      # Claude Code 2.1.346 shows a hint in the TUI when this is off
tmx display -p '#{pid}' > "$S/tmux-server.pid"; tmx ls
