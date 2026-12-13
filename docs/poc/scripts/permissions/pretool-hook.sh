#!/bin/sh
# PreToolUse variant of the simulated daemon hook: same as perm-hook.sh but only acts on Bash.
# Non-Bash tools return immediately with no output.
D="${CCXPOC_DIR:?CCXPOC_DIR not set}"
in=$(cat)
tool=$(printf %s "$in" | jq -r .tool_name)
[ "$tool" = "Bash" ] || exit 0
printf '%s' "$in" | CCXPOC_TAG=pretool sh "$(dirname "$0")/perm-hook.sh"
