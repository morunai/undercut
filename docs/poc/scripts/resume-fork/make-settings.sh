#!/bin/sh
# make-settings.sh > settings.json : emit a --settings file that registers hooklog.sh for session-lifecycle hooks.
# Usage: claude --settings "$(./make-settings.sh > $TMPDIR/ccxpoc-settings.json; echo $TMPDIR/ccxpoc-settings.json)"
H="$(cd "$(dirname "$0")" && pwd)/hooklog.sh"
jq -n --arg h "$H" '{hooks: ([ "SessionStart","SessionEnd","UserPromptSubmit","PreCompact","PostCompact","Stop" ]
  | map({key: ., value: [{hooks: [{type: "command", command: $h}]}]}) | from_entries)}'
