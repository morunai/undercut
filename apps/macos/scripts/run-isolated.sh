#!/bin/sh
# Run the built app against a throwaway daemon: its own CCX_HOME, port, tmux server and launchd label, so the real
# ccx (port 47800, tmux -L ccx, dev.ccx.daemon) is never touched. The app installs that daemon itself (onboarding).
#
#   run-isolated.sh <path/to/ccx.app> [state-dir]      start (state dir default: $TMPDIR/ccx-isolated)
#   run-isolated.sh --clean [state-dir]                stop the throwaway daemon + tmux server, delete the state
set -eu
STATE="${2:-${TMPDIR:-/tmp}/ccx-isolated}"
LABEL="dev.ccx.daemon.isolated"
PORT="${CCX_PORT:-47911}"
SOCKET="ccx-isolated"

if [ "${1:-}" = "--clean" ]; then
  STATE="${2:-${TMPDIR:-/tmp}/ccx-isolated}"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  tmux -L "$SOCKET" kill-server 2>/dev/null || true
  rm -rf "$STATE"
  defaults delete "dev.ccx.mac.$LABEL.$PORT" 2>/dev/null || true
  echo "cleaned $STATE"
  exit 0
fi

APP="${1:?usage: run-isolated.sh <ccx.app> [state-dir]}"
mkdir -p "$STATE"
exec env \
  CCX_HOME="$STATE/home" \
  CCX_PORT="$PORT" \
  CCX_LAUNCHD_LABEL="$LABEL" \
  CCX_LAUNCH_AGENTS_DIR="$STATE/LaunchAgents" \
  CCX_INSTALL_DIR="$STATE/install" \
  CCX_BIN_DIR="$STATE/bin" \
  CCX_TMUX_SOCKET="$SOCKET" \
  CCX_TAILSCALE=off \
  CCX_WORKTREE_ROOT="$STATE/worktrees" \
  "$APP/Contents/MacOS/ccx"
