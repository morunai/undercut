#!/bin/sh
# Generic logging hook: appends {"ts":..,"payload":<stdin>} to $CCXPOC_DIR/events.jsonl, prints nothing.
D="${CCXPOC_DIR:?CCXPOC_DIR not set}"
in=$(cat)
ts=$(perl -MTime::HiRes=time -e 'printf "%.3f", time')
printf '%s' "$in" | jq -c --arg ts "$ts" '{ts:($ts|tonumber), payload:.}' >> "$D/events.jsonl" 2>/dev/null \
  || printf '{"ts":%s,"raw":%s}\n' "$ts" "$(printf %s "$in" | jq -Rs .)" >> "$D/events.jsonl"
exit 0
