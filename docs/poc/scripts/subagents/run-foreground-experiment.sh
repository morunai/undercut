#!/bin/sh
# Experiment 3 (headless): force a FOREGROUND Agent by disabling background tasks
# (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1) to observe hook ordering for synchronous subagents.
# Usage: run-foreground-experiment.sh <scratch-dir>
# Produces <scratch>/run3/{hooks.jsonl,files.log,stream.jsonl}. Uses --settings (merged with user settings).
set -eu
S="$1"; D=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$S/repo3" "$S/run3"
cd "$S/repo3"; [ -d .git ] || { git init -q; echo hi > README; git add .; git -c user.email=a@b -c user.name=poc commit -qm init; }
SLUG=$(pwd -P | sed 's#[/.]#-#g'); echo "$SLUG" > "$S/slug3"
[ -f "$S/settings.json" ] || "$D/make-settings.sh" "$D/hook-logger.sh" > "$S/settings.json"
: > "$S/run3/hooks.jsonl"; : > "$S/run3/files.log"
"$D/watch-files.sh" "$S/run3/files.log" "$HOME/.claude/projects/$SLUG" "/private/tmp/claude-$(id -u)/$SLUG" &
WPID=$!
export CCX_POC_HOOKLOG="$S/run3/hooks.jsonl" CCX_THREAD_ID=poc-run3 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
P='Do exactly these steps, nothing else:
1) Call the Agent tool with subagent_type "general-purpose", description "fg check", prompt "Run the bash command: sleep 2; echo PONG . Then reply with exactly the word PONG."
2) Call the Bash tool with run_in_background set to true and command: sleep 2; echo BGTRY
3) Reply with the single word DONE.'
perl -e 'alarm shift; exec @ARGV' 180 claude -p --model haiku --settings "$S/settings.json" \
  --allowedTools "Bash" "Agent" --output-format stream-json --verbose "$P" > "$S/run3/stream.jsonl" 2> "$S/run3/stderr.txt" || true
kill "$WPID" 2>/dev/null || true
echo "hooks: $(wc -l < "$S/run3/hooks.jsonl")  file-events: $(wc -l < "$S/run3/files.log")"
