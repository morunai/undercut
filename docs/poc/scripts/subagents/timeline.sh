#!/bin/sh
# Print a compact hook timeline (ms since first event) from a hook-logger log.
# Usage: timeline.sh hooks.jsonl
T0=$(head -1 "$1" | jq .ts_ms)
jq -c --argjson t0 "$T0" '{dt:(.ts_ms-$t0), ev:.argv_event, tool:.payload.tool_name,
  tuid:((.payload.tool_use_id // "")[-6:]), agent_id:.payload.agent_id,
  bg:(.payload.background_tasks | if .==null then null else map(.id+":"+.type+":"+.status) end),
  prompt:(.payload.prompt | if .==null then null else .[0:24] end)}' "$1"
