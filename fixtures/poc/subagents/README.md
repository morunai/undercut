# Subagent / background-task fixtures (M0)

Tiny, redacted captures from a synthetic `claude -p --model haiku` run (Claude Code 2.1.346) in a throwaway
scratch repo. Prompts are synthetic ("pong check", `sleep 6; echo BGDONE`). Home dir replaced with `/Users/USER`.
Thinking text redacted; api-request / blob / bookkeeping lines dropped; only user / assistant / system /
queue-operation / queued_command / task_status lines kept.

- `hooks-print-mode.jsonl` — hook stdin for every event in the `-p` run (`{ts_ms, argv_event, ccx_thread, payload}`).
- `hooks-tui-mode.jsonl`   — same, interactive TUI in tmux (3 prompts: async agent + bg shell, "foreground" agent, kill mid-run).
- `hooks-foreground-mode.jsonl` — same, `-p` with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (foreground Agent, Bash without `run_in_background`).
- `projects/SLUG/<session>.jsonl` and `projects/SLUG/<session>/subagents/agent-<id>.{jsonl,meta.json}` — layout sample.

See `docs/poc/subagents-background.md`.
