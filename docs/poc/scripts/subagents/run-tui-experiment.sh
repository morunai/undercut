#!/bin/sh
# Experiment 2 (interactive TUI in a PRIVATE tmux socket). Steps are printed; run them one by one.
# Usage: run-tui-experiment.sh <scratch-dir> start|trust|prompt "<text>"|wait-stop <n>|kill
set -eu
S="$1"; CMD="$2"; D=$(cd "$(dirname "$0")" && pwd); SOCK=ccxpoc-sa
mkdir -p "$S/repo2" "$S/run2"
pause() { perl -e 'select(undef,undef,undef,$ARGV[0])' "$1"; }
case "$CMD" in
start)
  cd "$S/repo2"; [ -d .git ] || { git init -q; echo hi > README; git add .; git -c user.email=a@b -c user.name=poc commit -qm init; }
  SLUG=$(pwd -P | sed 's#[/.]#-#g')
  "$D/make-settings.sh" "$D/hook-logger.sh" > "$S/settings.json"
  : > "$S/run2/hooks.jsonl"; : > "$S/run2/files.log"
  nohup "$D/watch-files.sh" "$S/run2/files.log" "$HOME/.claude/projects/$SLUG" "/private/tmp/claude-$(id -u)/$SLUG" >/dev/null 2>&1 &
  echo $! > "$S/run2/watcher.pid"
  tmux -L $SOCK new-session -d -s poc -x 220 -y 50 -c "$S/repo2" \
    "env CCX_POC_HOOKLOG=$S/run2/hooks.jsonl CCX_THREAD_ID=poc-tui claude --model haiku --settings $S/settings.json --allowedTools Bash Agent"
  tmux -L $SOCK list-panes -a -F '#{pane_pid}' > "$S/run2/claude.pid"; pause 3
  tmux -L $SOCK capture-pane -p -t poc | tail -20 ;;
trust)   # trust dialog defaults to "No, exit": move down then confirm
  tmux -L $SOCK send-keys -t poc Down; pause 0.4; tmux -L $SOCK send-keys -t poc Enter; pause 3
  tmux -L $SOCK capture-pane -p -t poc | tail -12 ;;
prompt)
  tmux -L $SOCK send-keys -t poc -l "$3"; pause 0.3; tmux -L $SOCK send-keys -t poc Enter ;;
wait-stop)  # wait until at least N Stop hooks have been logged (max 60s)
  i=0; while [ $i -lt 120 ]; do pause 0.5; i=$((i+1)); [ "$(grep -c '"Stop"' "$S/run2/hooks.jsonl")" -ge "$3" ] && break; done
  tmux -L $SOCK capture-pane -p -t poc | grep -v '^\s*$' | tail -25 ;;
kill)
  tmux -L $SOCK kill-server || true; kill "$(cat "$S/run2/watcher.pid")" 2>/dev/null || true ;;
esac
