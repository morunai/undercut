#!/usr/bin/env bash
# Structure-only survey of ~/.claude/projects transcripts. Prints counts of
# field names / type values; never prints message text.
# Usage: survey-schema.sh [root]   (default: ~/.claude/projects)
set -euo pipefail
ROOT="${1:-$HOME/.claude/projects}"
cd "$ROOT"

main_files() { find . -mindepth 2 -maxdepth 2 -name '*.jsonl' -print0; }
sub_files()  { find . -path '*/subagents/*' -name 'agent-*.jsonl' -print0; }
all_files()  { main_files; sub_files; }

hdr() { printf '\n=== %s ===\n' "$1"; }

hdr "file counts"
echo "main session jsonl: $(main_files | tr -cd '\0' | wc -c)"
echo "subagent jsonl:     $(sub_files | tr -cd '\0' | wc -c)"
echo "meta.json:          $(find . -name 'agent-*.meta.json' | wc -l)"

hdr "top-level .type (main)"
main_files | xargs -0 cat | jq -r '.type // "<none>"' 2>/dev/null | sort | uniq -c | sort -rn
hdr "top-level .type (subagent)"
sub_files | xargs -0 cat | jq -r '.type // "<none>"' 2>/dev/null | sort | uniq -c | sort -rn

hdr "system .subtype (all)"
all_files | xargs -0 cat | jq -r 'select(.type=="system") | .subtype // "<none>"' 2>/dev/null | sort | uniq -c | sort -rn

hdr "attachment .attachment.type (all)"
all_files | xargs -0 cat | jq -r 'select(.type=="attachment") | .attachment.type // "<none>"' 2>/dev/null | sort | uniq -c | sort -rn

hdr "assistant content block types"
all_files | xargs -0 cat | jq -r 'select(.type=="assistant") | .message.content[]? | .type' 2>/dev/null | sort | uniq -c | sort -rn
hdr "user content: string vs array; block types"
all_files | xargs -0 cat | jq -r 'select(.type=="user") | (.message.content|type) as $t | if $t=="array" then (.message.content[]|.type) else "<string>" end' 2>/dev/null | sort | uniq -c | sort -rn

hdr "tool_use names (assistant)"
all_files | xargs -0 cat | jq -r 'select(.type=="assistant") | .message.content[]? | select(.type=="tool_use") | .name' 2>/dev/null | sed -E 's/^mcp__([^_]+)__.*/mcp__\1__*/' | sort | uniq -c | sort -rn | head -40

hdr "top-level keys per type (union, with counts)"
all_files | xargs -0 cat | jq -r '(.type // "<none>") as $t | keys[] | "\($t)\t\(.)"' 2>/dev/null | sort | uniq -c | sort -k2,2 -k1,1rn

hdr "isSidechain values by file kind"
echo -n "main: "; main_files | xargs -0 cat | jq -r 'select(has("isSidechain"))|.isSidechain' 2>/dev/null | sort | uniq -c | tr '\n' ' '; echo
echo -n "sub:  "; sub_files  | xargs -0 cat | jq -r 'select(has("isSidechain"))|.isSidechain' 2>/dev/null | sort | uniq -c | tr '\n' ' '; echo

hdr "toolUseResult keys for Agent/Task tool results (main)"
main_files | xargs -0 cat | jq -r 'select(.type=="user" and (.toolUseResult|type)=="object" and (.toolUseResult|has("agentId"))) | .toolUseResult | keys | join(",")' 2>/dev/null | sort | uniq -c | sort -rn | head
hdr "toolUseResult keys for Bash results with backgroundTaskId (main)"
main_files | xargs -0 cat | jq -r 'select(.type=="user" and (.toolUseResult|type)=="object" and (.toolUseResult|has("backgroundTaskId"))) | .toolUseResult | keys | join(",")' 2>/dev/null | sort | uniq -c | sort -rn | head
