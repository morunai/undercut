#!/bin/bash
# placeholder: ph.sh <tid> <sid> <dir>
tid=$1 sid=$2 dir=$3
echo "[ccx-lazy] $tid waiting for tab open ($(date +%T))"
tmux -L ccxpoc-vf wait-for "ccx-open-$tid"
echo "[ccx-lazy] $tid released ($(date +%T))" >> /private/tmp/claude-501/s/459903984841/scratchpad/m0/verify/lazy/released.log
cd "$dir" && exec /private/tmp/claude-501/s/459903984841/scratchpad/m0/verify/ce.sh env CCX_THREAD_ID=$tid claude --resume "$sid" --model haiku
