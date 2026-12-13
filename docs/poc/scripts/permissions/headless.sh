#!/bin/sh
# headless.sh <rundir> <decision-json|none> <prompt>: run `claude -p` (clean env) with the permreq settings,
# dropping <decision-json> into the decision file 2s after the PermissionRequest hook starts.
S="$(cd "$(dirname "$0")" && pwd)"; R="$1"; DEC="$2"; P="$3"; REPO="${CCXPOC_REPO:?}"
mkdir -p "$R"; [ -f "$R/settings.json" ] || "$S/mksettings.sh" "$R" permreq 600 "${CCXPOC_WAIT:-10}" > "$R/settings.json"
rm -f "$R/decision.json"
( cd "$REPO" && env -i HOME="$HOME" USER="$USER" PATH="$PATH" TERM=dumb LANG=en_US.UTF-8 \
    claude -p --model haiku --strict-mcp-config --settings "$R/settings.json" --output-format json "$P" > "$R/out.json" 2> "$R/err.txt"; echo "exit=$?" >> "$R/err.txt" ) &
CP=$!
if [ "$DEC" != none ]; then
  end=$(( $(date +%s) + 90 ))
  while ! grep -q ' START ' "$R/perm.log" 2>/dev/null && [ "$(date +%s)" -lt "$end" ]; do perl -e 'select(undef,undef,undef,0.1)'; done
  perl -e 'select(undef,undef,undef,2)'; printf '%s\n' "$DEC" > "$R/decision.json"
fi
wait $CP
cat "$R/perm.log" 2>/dev/null; cat "$R/err.txt"
jq -c '{is_error, result: (.result|.[0:300]), permission_denials, num_turns, session_id}' "$R/out.json"
jq -c '.payload | {e:.hook_event_name, tool:.tool_name, cmd:.tool_input.command, nt:.notification_type, pm:.permission_mode}' "$R/events.jsonl"
