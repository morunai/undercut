#!/bin/bash
# inject-test.sh <target> <thread> <file> <mode>: inject, then report what the UserPromptSubmit hook received
# (bytes, whether wrapped in <pasted_content>, byte-identical or not, latency inject -> hook).
. "$(dirname "$0")/common.sh"
t=$1; th=$2; in=$3; mode=$4; P="$S/logs/prompts"; mkdir -p "$P"
n0=$(ls "$P" | wc -l); t0=$(perl -MTime::HiRes=time -e 'printf "%.2f", time')
"$HERE/inject.sh" "$t" "$in" "$mode"
end=$(( $(date +%s)+40 )); while [ "$(ls "$P" | wc -l)" -le "$n0" ] && [ "$(date +%s)" -lt "$end" ]; do nap 0.2; done
t1=$(perl -MTime::HiRes=time -e 'printf "%.2f", time')
f=$(ls -t "$P"/*"$th".txt | head -1)
echo "== $(basename "$in") via $mode: input_bytes=$(wc -c < "$in") prompt_bytes=$(wc -c < "$f") wrapped=$(grep -c pasted_content "$f") identical=$(cmp -s "$in" "$f" && echo yes || echo no) inject_to_hook=$(echo "$t1 - $t0" | bc)s"
"$HERE/waitfor.sh" "$t" '✻ .* · done' 60 >/dev/null; nap 2
