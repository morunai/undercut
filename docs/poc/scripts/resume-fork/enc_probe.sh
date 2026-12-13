#!/bin/sh
# enc_probe.sh DIR... : for each DIR, run a tiny `claude -p` there and print cwd -> project dir actually created.
D0=$(cd "$(dirname "$0")" && pwd)
for d in "$@"; do
  sid=$(cd "$d" && "$D0/tmo.sh" 120 "$D0/cleanenv.sh" claude -p "Reply with exactly: OK" --model haiku --output-format json </dev/null 2>/dev/null | jq -r .session_id)
  f=$(ls -d "$HOME"/.claude/projects/*/"$sid".jsonl 2>/dev/null | head -1)
  printf '%s\n  cwd(len=%s) -> %s (len=%s)\n' "$d" "${#d}" "$(basename "$(dirname "$f")")" "$(basename "$(dirname "$f")" | awk '{print length($0)}')"
done
