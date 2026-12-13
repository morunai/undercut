#!/bin/bash
# inject.sh <target> <file> [mode]   mode: paste (default) | literal
# paste:   load-buffer + paste-buffer -p (bracketed paste), then Enter.  Recommended.
# literal: send-keys -l, then Enter.  Fine for short single lines; long text gets split into many pastes.
# WARNING: does NOT check TUI state. See safe-inject.sh.
. "$(dirname "$0")/common.sh"
t="$1"; f="$2"; mode="${3:-paste}"; buf="ccx-inj-$$"
if [ "$mode" = literal ]; then tmx send-keys -t "$t" -l -- "$(cat "$f")"
else tmx load-buffer -b "$buf" "$f" && tmx paste-buffer -p -d -b "$buf" -t "$t"; fi
nap 0.4
tmx send-keys -t "$t" Enter
