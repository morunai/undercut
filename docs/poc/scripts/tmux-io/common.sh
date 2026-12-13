#!/bin/bash
# Shared settings for the tmux-io PoC scripts. Source it: `. common.sh`
# CCX_POC_DIR  scratch dir (holds repo/, logs/, settings files)   default: $PWD
# CCX_POC_SOCK private tmux socket name (tmux -L)                   default: ccxpoc-io
S="${CCX_POC_DIR:-$PWD}"
SOCK="${CCX_POC_SOCK:-ccxpoc-io}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmx() { tmux -L "$SOCK" "$@"; }
nap() { perl -e "select(undef,undef,undef,$1)"; }   # sub-second sleep that works where `sleep` is blocked
