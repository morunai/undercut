#!/bin/bash
# Show that `tmux wait-for -S` before anyone waits is latched exactly once (no lost-wakeup race for lazy windows).
. "$(dirname "$0")/common.sh"
tmx wait-for -S ccx-open-yy
s=$(date +%s); "$HERE/to.pl" 3 tmux -L "$SOCK" wait-for ccx-open-yy; echo "first wait after pre-signal took $(( $(date +%s)-s ))s"
s=$(date +%s); "$HERE/to.pl" 3 tmux -L "$SOCK" wait-for ccx-open-yy; echo "second wait took $(( $(date +%s)-s ))s (blocks: the latch is consumed)"
