#!/bin/sh
# mksettings-multi.sh <rundir> <hook-timeout-s> <script-wait-s>
# Like mksettings.sh permreq, but registers TWO PermissionRequest hooks in separate matcher groups:
#   A = perm-hook.sh (decision-file waiter, "ccx"), B = scripted-hook.sh hookB (behaviour from hookB.json)
S="$(cd "$(dirname "$0")" && pwd)"
RUN="$1"; TO="$2"; WAIT="$3"
"$S/mksettings.sh" "$RUN" permreq "$TO" "$WAIT" | jq --arg b "CCXPOC_DIR='$RUN' sh '$S/scripted-hook.sh' hookB" --argjson to "$TO" \
  '.hooks.PermissionRequest += [{matcher:"*", hooks:[{type:"command", command:$b, timeout:$to}]}]'
