#!/bin/sh
# scripted-hook.sh <name>: behaviour is read per call from $CCXPOC_DIR/<name>.json
#   {"sleep":secs, "stdout":"...", "stderr":"...", "exit":code}
# Missing file => exit 0 with no output (a "no-op" hook, like Orca's without ORCA_AGENT_HOOK_PORT).
D="${CCXPOC_DIR:?}"; N="${1:-hookB}"; C="$D/$N.json"
in=$(cat)
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
[ -f "$C" ] || { echo "$(now) $N noop" >> "$D/perm.log"; exit 0; }
echo "$(now) $N START cfg=$(jq -c . "$C")" >> "$D/perm.log"
trap 'echo "$(now) $N SIGTERM" >> "$D/perm.log"; exit 143' TERM
s=$(jq -r '.sleep // 0' "$C"); [ "$s" = 0 ] || perl -e "select(undef,undef,undef,$s)"
out=$(jq -r '.stdout // empty' "$C"); err=$(jq -r '.stderr // empty' "$C")
[ -z "$out" ] || printf '%s\n' "$out"
[ -z "$err" ] || printf '%s\n' "$err" >&2
echo "$(now) $N END" >> "$D/perm.log"
exit "$(jq -r '.exit // 0' "$C")"
