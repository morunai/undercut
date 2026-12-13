#!/bin/sh
# Usage: mksettings.sh <rundir> <mechanism: permreq|pretool|none> <hook-timeout-s> <script-wait-s> [exitcode]
# Prints a settings JSON (for `claude --settings <file>`) that registers:
#  - the simulated daemon hook on PermissionRequest (or PreToolUse), matcher "*"
#  - logging hooks on Notification, PreToolUse, PostToolUse(Failure), PermissionDenied, Stop, SessionStart, UserPromptSubmit
S="$(cd "$(dirname "$0")" && pwd)"
RUN="$1"; MECH="$2"; TO="$3"; WAIT="$4"; EXITC="${5:-0}"
env_prefix="CCXPOC_DIR='$RUN' CCXPOC_WAIT=$WAIT CCXPOC_EXIT=$EXITC"
jq -n --arg log "$env_prefix sh '$S/log-hook.sh'" \
      --arg perm "$env_prefix sh '$S/perm-hook.sh'" \
      --arg pre "$env_prefix sh '$S/pretool-hook.sh'" \
      --arg mech "$MECH" --argjson to "$TO" '
  def h(c): [{matcher:"*", hooks:[{type:"command", command:c}]}];
  def ht(c): [{matcher:"*", hooks:[{type:"command", command:c, timeout:$to}]}];
  {hooks: {
     Notification: h($log),
     PostToolUse: h($log),
     PostToolUseFailure: h($log),
     PermissionDenied: h($log),
     Stop: h($log),
     SessionStart: h($log),
     UserPromptSubmit: h($log)
  }}
  | if $mech=="permreq" then .hooks.PermissionRequest = ht($perm) | .hooks.PreToolUse = h($log)
    elif $mech=="pretool" then .hooks.PreToolUse = ht($pre) + h($log) | .hooks.PermissionRequest = h($log)
    else .hooks.PreToolUse = h($log) | .hooks.PermissionRequest = h($log) end'
