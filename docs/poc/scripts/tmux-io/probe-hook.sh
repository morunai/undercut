#!/bin/sh
# Hook probe: appends one line per hook event to $CCX_POC_LOG with the event name, the CCX_* env the hook
# process sees, the payload key list and a few short payload fields. Never blocks, always exits 0.
# UserPromptSubmit prompts are also saved verbatim to <logdir>/prompts/<ts>-<pid>-<thread>.txt (for injection tests).
LOG="${CCX_POC_LOG:-/tmp/ccx-poc-hooks.log}"
payload=$(cat)
ev=$(printf '%s' "$payload" | jq -r '.hook_event_name // "?"' 2>/dev/null)
extra=$(printf '%s' "$payload" | jq -c '{session_id: (.session_id//""|.[0:8]), source, reason, tool_name, permission_mode, agent_type, mcp_server, notification_type, message: (.message // null | if . then .[0:80] else . end), prompt: (.prompt // null | if . then .[0:60] else . end)} | with_entries(select(.value != null))' 2>/dev/null)
printf '%s ev=%s CCX_THREAD_ID=%s CCX_DAEMON_URL=%s ppid=%s keys=%s %s\n' "$(date +%H:%M:%S)" "$ev" "${CCX_THREAD_ID-<unset>}" "${CCX_DAEMON_URL-<unset>}" "$PPID" "$(printf '%s' "$payload" | jq -c 'keys' 2>/dev/null)" "$extra" >> "$LOG"
if [ "$ev" = "UserPromptSubmit" ]; then d="${LOG%/*}/prompts"; mkdir -p "$d"; printf '%s' "$payload" | jq -j '.prompt' > "$d/$(date +%s)-$$-${CCX_THREAD_ID-x}.txt"; fi
exit 0
