#!/bin/bash
# Statusline relay: copy stdin to a log (stand-in for the POST to the daemon), then feed the SAME bytes to the
# user's real statusline command and print its output unchanged.
# NOTE (PoC finding): appending from several concurrent relays to one file interleaves lines when they fire in the
# same instant (e.g. at a rate-limit reset). The real relay should POST each payload as one HTTP request.
LOG="${CCX_POC_SL_LOG:-/tmp/ccx-poc-statusline.jsonl}"
REAL="${CCX_REAL_STATUSLINE:-bash $HOME/.claude/statusline-1b.sh}"
input=$(cat)
printf '{"ts":%s,"thread":"%s","daemon":"%s","stdin":%s}\n' "$(date +%s)" "${CCX_THREAD_ID-}" "${CCX_DAEMON_URL-}" "$input" >> "$LOG" 2>/dev/null &
printf '%s' "$input" | eval "$REAL"
