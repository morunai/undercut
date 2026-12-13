#!/bin/sh
# cleanenv.sh cmd... : run cmd with a "plain terminal" environment (strips CLAUDE*/CLAUDECODE vars
# inherited from a parent Claude Code session, which otherwise mark the child as a subprocess session).
# Keeps HOME/USER/PATH/TERM/LANG/TMPDIR/SHELL and any CCX_*/CCXPOC_* vars.
exec env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" SHELL="${SHELL:-/bin/zsh}" \
  PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TERM="${TERM:-xterm-256color}" LANG="${LANG:-en_US.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" \
  $(env | grep -E '^(CCX_|CCXPOC_)[A-Z_]*=' | tr '\n' ' ') "$@"
