#!/bin/sh
# Simulated ccx permission hook (stands in for the daemon round-trip).
# - logs the PermissionRequest stdin payload to $CCXPOC_DIR/req-<ts>.json
# - polls for $CCXPOC_DIR/decision.json for up to $CCXPOC_WAIT seconds
# - if found: prints it verbatim on stdout (the hook's JSON decision) and exits 0
# - if not:   exits 0 with empty stdout (=> "no decision", Claude Code shows its TUI prompt)
# Optional: CCXPOC_EXIT=<code> to exit with that code after timeout instead of 0.
D="${CCXPOC_DIR:?CCXPOC_DIR not set}"
WAIT="${CCXPOC_WAIT:-30}"
TAG="${CCXPOC_TAG:-ccx}"
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
in=$(cat)
id=$(now)
printf '%s\n' "$in" > "$D/req-$TAG-$id.json"
echo "$id $TAG START pid=$$ event=$(printf %s "$in" | jq -r .hook_event_name) tool=$(printf %s "$in" | jq -r .tool_name)" >> "$D/perm.log"
trap 'echo "$(now) $TAG SIGTERM (started $id)" >> "$D/perm.log"; exit 143' TERM
trap 'echo "$(now) $TAG SIGINT (started $id)" >> "$D/perm.log"; exit 130' INT
trap 'echo "$(now) $TAG SIGHUP (started $id)" >> "$D/perm.log"; exit 129' HUP
end=$(( $(date +%s) + WAIT ))
while [ "$(date +%s)" -lt "$end" ]; do
  if [ -f "$D/decision.json" ]; then
    out=$(cat "$D/decision.json"); rm -f "$D/decision.json"
    echo "$(now) $TAG DECIDED (started $id) $out" >> "$D/perm.log"
    printf '%s\n' "$out"
    exit 0
  fi
  perl -e 'select(undef,undef,undef,0.2)'
done
echo "$(now) $TAG NO-DECISION after ${WAIT}s (started $id)" >> "$D/perm.log"
exit "${CCXPOC_EXIT:-0}"
