#!/bin/sh
# ccx PoC hook logger: appends one JSON line per hook invocation to $CCXPOC_HOOKLOG
# (default: $TMPDIR/ccxpoc-hooklog.jsonl). Records stdin payload + selected env.
LOG="${CCXPOC_HOOKLOG:-${TMPDIR:-/tmp}/ccxpoc-hooklog.jsonl}"
payload=$(cat)
jq -nc --argjson p "${payload:-null}" \
  --arg ts "$(date +%s)" \
  --arg thread "${CCX_THREAD_ID-<unset>}" \
  --arg daemon "${CCX_DAEMON_URL-<unset>}" \
  --arg projdir "${CLAUDE_PROJECT_DIR-<unset>}" \
  --arg envfile "${CLAUDE_ENV_FILE-<unset>}" \
  --arg pwd "$PWD" \
  --arg ppid "$PPID" \
  --arg tmux "${TMUX_PANE-<unset>}" \
  '{ts:$ts, env:{CCX_THREAD_ID:$thread, CCX_DAEMON_URL:$daemon, CLAUDE_PROJECT_DIR:$projdir, CLAUDE_ENV_FILE:$envfile, PWD:$pwd, PPID:$ppid, TMUX_PANE:$tmux}, payload:$p}' >> "$LOG"
exit 0
