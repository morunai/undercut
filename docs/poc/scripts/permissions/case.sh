#!/bin/sh
# case.sh <window> <rundir> <label> <prompt> <hookB-json|none> <delay-s> <decision-json|none> <observe-s>
# Runs one experiment case (see exp-decide.sh) with hook B configured, then prints a summary:
# hook log lines, whether the TUI prompt was visible in each snapshot, and the final pane excerpt.
S="$(cd "$(dirname "$0")" && pwd)"
W="$1"; R="$2"; L="$3"; P="$4"; HB="$5"; DELAY="$6"; DEC="$7"; OBS="$8"
if [ "$HB" = none ]; then rm -f "$R/hookB.json"; else printf '%s\n' "$HB" > "$R/hookB.json"; fi
n0=$(wc -l < "$R/perm.log" 2>/dev/null || echo 0)
"$S/exp-decide.sh" "$W" "$R" "$P" "$DELAY" "$DEC" "$OBS" "$L"
echo "--- hook log"; tail -n +$((n0+1)) "$R/perm.log"
echo "--- prompt visible per snapshot:"; for f in "$R/$L"/snaps/*.txt; do printf '%s' "$(grep -c 'Do you want to proceed' "$f")"; done; echo
echo "--- final pane"; grep -v '^\s*$' "$(ls "$R/$L"/snaps/*.txt | tail -1)" | grep -v -E '^ *(context|5h limit|7d limit|● Haiku)' | tail -16
