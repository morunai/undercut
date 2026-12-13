#!/bin/bash
# waitfor.sh <target> <extended-regex> [timeout_s] -- poll capture-pane until regex matches; exit 1 on timeout.
. "$(dirname "$0")/common.sh"
t="$1"; re="$2"; to="${3:-30}"; end=$(( $(date +%s) + to ))
while [ "$(date +%s)" -lt "$end" ]; do
  if tmx capture-pane -p -t "$t" 2>/dev/null | grep -Eq -- "$re"; then exit 0; fi
  nap 0.3
done
echo "TIMEOUT waiting for /$re/ in $t" >&2; exit 1
