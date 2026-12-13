#!/bin/bash
# append stdin + selected env as one JSON line
in=$(cat)
printf '%s\n' "$(jq -c --arg ev "$1" --arg tid "${CCX_THREAD_ID:-<unset>}" --arg ts "$(perl -MTime::HiRes=time -e 'printf "%.3f", time')" '{ev:$ev,ts:$ts,tid:$tid,p:.}' <<<"$in")" >> /private/tmp/claude-501/s/459903984841/scratchpad/m0/verify/logs/hooks.jsonl
exit 0
