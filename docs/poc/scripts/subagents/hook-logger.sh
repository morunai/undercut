#!/bin/sh
# ccx PoC hook logger: appends {"ts_ms":..,"argv_event":..,"payload":<stdin>} to $CCX_POC_HOOKLOG.
# Always exits 0 and prints nothing so it never affects Claude Code behaviour.
LOG="${CCX_POC_HOOKLOG:-/tmp/ccx-poc-hooks.jsonl}"
payload=$(cat)
ts=$(perl -MTime::HiRes=time -e 'printf("%d", time()*1000)')
[ -n "$payload" ] || payload=null
printf '{"ts_ms":%s,"argv_event":"%s","ccx_thread":"%s","payload":%s}\n' "$ts" "$1" "${CCX_THREAD_ID:-}" "$payload" >> "$LOG"
exit 0
