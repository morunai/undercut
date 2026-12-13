#!/bin/sh
# snap.sh <window> <seconds> <outdir>: capture the pane every ~1s with a timestamp header
SOCK="${CCXPOC_SOCK:-ccxpoc-pm}"; n="$1"; secs="$2"; out="$3"; mkdir -p "$out"
i=0; while [ $i -lt "$secs" ]; do
  ts=$(perl -MTime::HiRes=time -e 'printf "%.3f", time')
  { echo "=== $ts"; tmux -L "$SOCK" capture-pane -p -t "poc:$n"; } > "$out/$(printf %03d $i).txt"
  i=$((i+1)); perl -e 'select(undef,undef,undef,1.0)'
done
