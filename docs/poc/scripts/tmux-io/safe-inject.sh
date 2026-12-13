#!/bin/bash
# safe-inject.sh <target> <file>  -- the injection procedure recommended for ccx (PoC version).
# Refuses to inject unless the TUI is at a plain, empty input prompt. In ccx the daemon should ALSO require
# its hook-derived status (no pending PermissionRequest / Notification permission_prompt) before calling this.
. "$(dirname "$0")/common.sh"
t="$1"; f="$2"
scr=$(tmx capture-pane -p -t "$t")
if printf '%s' "$scr" | grep -qE 'Do you want to proceed\?|tab to amend|esc to cancel|Send or clear your message to answer|trust this folder|Enter to confirm'; then
  echo "REFUSE: a dialog is open" >&2; exit 2; fi
# input line must be empty (a dimmed suggestion may be shown; it is not accepted by Enter)
last=$(printf '%s' "$scr" | grep -E '^❯' | tail -1)
case "$last" in "❯"|"❯ "|"❯ "*) ;; *) echo "REFUSE: no input prompt visible" >&2; exit 3;; esac
if printf '%s' "$scr" | grep -q 'esc to interrupt' && [ -z "${FORCE_QUEUE:-}" ]; then
  echo "REFUSE: Claude is busy; the prompt would be queued and delivered mid-turn (set FORCE_QUEUE=1 to allow)" >&2; exit 5; fi
first=$(head -c1 "$f")
case "$first" in /|!) echo "NOTE: prompt starts with '$first' -> TUI treats it as a slash command / bash-mode line, not a prompt" >&2;; esac
buf="ccx-inj-$$"
tmx load-buffer -b "$buf" "$f" && tmx paste-buffer -p -d -b "$buf" -t "$t"
nap 0.4
# re-check right before Enter: a permission dialog may have opened in between (Enter would answer "1. Yes")
if tmx capture-pane -p -t "$t" | grep -qE 'Do you want to proceed\?|tab to amend'; then
  echo "ABORT: dialog appeared before Enter; text left in input box (type-ahead)" >&2; exit 4; fi
tmx send-keys -t "$t" Enter
