#!/bin/bash
# Generate the --settings / --mcp-config files used by the PoC into $CCX_POC_DIR:
#   ccx-settings.json        hooks (probe) for 8 events + statusLine relay
#   ccx-settings-nosl.json   same without statusLine (to compare with the user's own statusline)
#   ccx-settings-allow.json  + permissions.allow ["mcp__ccx__whoami"]   (also tried "mcp__ccx" and "mcp__ccx__*")
#   mcp.json                 stdio MCP server "ccx" -> mcp-whoami.mjs
. "$(dirname "$0")/common.sh"
mkdir -p "$S/logs"
H="CCX_POC_LOG=$S/logs/hooks.log $HERE/probe-hook.sh"
jq -n --arg h "$H" --arg sl "CCX_POC_SL_LOG=$S/logs/statusline.jsonl $HERE/statusline-relay.sh" '
 def hk: [{hooks:[{type:"command", command:$h, timeout:5}]}];
 def hkm: [{matcher:"*", hooks:[{type:"command", command:$h, timeout:5}]}];
 {hooks:{SessionStart:hk, UserPromptSubmit:hk, Stop:hk, Notification:hk, SessionEnd:hk, PreToolUse:hkm, PermissionRequest:hkm, SubagentStop:hk},
  statusLine:{type:"command", command:$sl}}' > "$S/ccx-settings.json"
jq 'del(.statusLine)' "$S/ccx-settings.json" > "$S/ccx-settings-nosl.json"
jq '.permissions={allow:["mcp__ccx__whoami"]}' "$S/ccx-settings.json" > "$S/ccx-settings-allow.json"
jq -n --arg s "$HERE/mcp-whoami.mjs" --arg l "$S/logs/mcp.log" '{mcpServers:{ccx:{command:"node", args:[$s], env:{CCX_POC_MCP_LOG:$l}}}}' > "$S/mcp.json"
echo "wrote $S/{ccx-settings,ccx-settings-nosl,ccx-settings-allow,mcp}.json"
