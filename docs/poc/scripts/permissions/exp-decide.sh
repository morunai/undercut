#!/bin/sh
# exp-decide.sh <window> <rundir> <prompt> <delay-s> <decision-json|none> <snap-seconds> <label>
# Sends a prompt; when the hook logs START, waits <delay> s, then drops the decision file
# (the "daemon answer"); meanwhile snapshots the pane every second into <rundir>/<label>/.
S="$(cd "$(dirname "$0")" && pwd)"
W="$1"; R="$2"; P="$3"; DELAY="$4"; DEC="$5"; SN="$6"; L="$7"
mkdir -p "$R/$L"; rm -f "$R/decision.json"
before=$(grep -c ' START ' "$R/perm.log" 2>/dev/null || echo 0)
perl -MTime::HiRes=time -e 'printf "SEND %.3f\n", time' > "$R/$L/times.txt"
"$S/drive.sh" type "$W" "$P"
"$S/snap.sh" "$W" "$SN" "$R/$L/snaps" &
SNAP=$!
end=$(( $(date +%s) + 60 ))
while [ "$(grep -c ' START ' "$R/perm.log" 2>/dev/null || echo 0)" -le "$before" ] && [ "$(date +%s)" -lt "$end" ]; do
  perl -e 'select(undef,undef,undef,0.1)'
done
perl -MTime::HiRes=time -e 'printf "HOOK_SEEN %.3f\n", time' >> "$R/$L/times.txt"
perl -e "select(undef,undef,undef,$DELAY)"
if [ "$DEC" != "none" ]; then
  printf '%s\n' "$DEC" > "$R/decision.json.tmp" && mv "$R/decision.json.tmp" "$R/decision.json"
  perl -MTime::HiRes=time -e 'printf "DECISION_WRITTEN %.3f\n", time' >> "$R/$L/times.txt"
fi
wait $SNAP
cat "$R/$L/times.txt"
