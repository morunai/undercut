#!/bin/sh
# Experiment 1 (headless): one Agent subagent + one background Bash under `claude -p`.
# Usage: run-print-experiment.sh <scratch-dir>
# Produces <scratch>/run1/{hooks.jsonl,files.log,stream.jsonl}. Uses --settings (merged with user settings).
set -eu
S="$1"; D=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$S/repo1" "$S/run1"
cd "$S/repo1"; [ -d .git ] || { git init -q; echo hi > README; git add .; git -c user.email=a@b -c user.name=poc commit -qm init; }
SLUG=$(pwd -P | sed 's#[/.]#-#g')
"$D/make-settings.sh" "$D/hook-logger.sh" > "$S/settings.json"
: > "$S/run1/hooks.jsonl"; : > "$S/run1/files.log"
"$D/watch-files.sh" "$S/run1/files.log" "$HOME/.claude/projects/$SLUG" "/private/tmp/claude-$(id -u)/$SLUG" &
WPID=$!
export CCX_POC_HOOKLOG="$S/run1/hooks.jsonl" CCX_THREAD_ID=poc-run1
P='Do exactly these steps, nothing else:
1) Call the Agent tool with subagent_type "general-purpose", description "pong check", prompt "Run the bash command: sleep 3; echo PONG . Then reply with exactly the word PONG."
2) Call the Bash tool with run_in_background set to true and command: sleep 6; echo BGDONE
3) Reply with the single word LAUNCHED and stop. Do not wait for or check the background shell.'
perl -e 'alarm shift; exec @ARGV' 240 claude -p --model haiku --settings "$S/settings.json" \
  --allowedTools "Bash" "Agent" --output-format stream-json --verbose "$P" > "$S/run1/stream.jsonl" 2> "$S/run1/stderr.txt" || true
kill "$WPID" 2>/dev/null || true
echo "hooks: $(wc -l < "$S/run1/hooks.jsonl")  file-events: $(wc -l < "$S/run1/files.log")"
