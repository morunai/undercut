#!/bin/bash
# wait.sh <target> <regex> <maxsec> : poll capture-pane until regex matches; prints last screen on timeout
t=$1; re=$2; max=${3:-30}; end=$(( $(date +%s) + max ))
while [ $(date +%s) -lt $end ]; do
  if tmux -L ccxpoc-vf capture-pane -p -t "$t" 2>/dev/null | grep -Eq "$re"; then echo "MATCH: $re"; exit 0; fi
  perl -e 'select(undef,undef,undef,0.5)'
done
echo "TIMEOUT waiting for: $re"; tmux -L ccxpoc-vf capture-pane -p -t "$t" | grep -v '^\s*$' | tail -15; exit 1
