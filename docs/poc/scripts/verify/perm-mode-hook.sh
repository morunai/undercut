#!/bin/bash
# verifier PermissionRequest hook: behaviour chosen by $D/mode (allow|deny|none|block|sleep)
D=/private/tmp/claude-501/s/459903984841/scratchpad/m0/verify/perm
in=$(cat); ts(){ perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
mode=$(cat $D/mode 2>/dev/null || echo none)
echo "$(ts) START mode=$mode pid=$$ $(jq -c '{tool_name,tool_input,permission_mode,keys:keys}' <<<"$in")" >> $D/hook.log
trap 'echo "$(ts) SIGTERM pid=$$" >> $D/hook.log; exit 0' TERM
case $mode in
  allow) echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';;
  deny)  echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"VFDENY: the verifier refused this; reply with the word REFUSED"}}}';;
  none)  ;;
  block) for i in $(seq 1 16); do [ -f $D/decision ] && { cat $D/decision; rm -f $D/decision; echo "$(ts) DECIDED" >> $D/hook.log; exit 0; }; perl -e 'select(undef,undef,undef,0.5)'; done ;;
  sleep) perl -e 'select(undef,undef,undef,0.5) for 1..120' & wait $! ;;
esac
echo "$(ts) END mode=$mode pid=$$" >> $D/hook.log
exit 0
