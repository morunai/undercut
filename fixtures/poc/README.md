# PoC fixtures (M0)

Shapes captured from Claude Code 2.1.346 during the M0 PoC. No secrets, no content from the user's real sessions, and
home paths are replaced with `/Users/USER`.

Two kinds of fixture live here:

- **Synthetic payloads** (this directory's `*.json`): hook stdin shapes from the permission PoC
  (`docs/poc/permissions.md`) with placeholder ids and paths.
  - `statusline-stdin.json`: statusLine command stdin (key shape from `docs/poc/tmux-io-statusline-mcp.md`, values
    synthetic).
  - `statusline-stdin.api-backend.json`: the same stdin as an API-key / Bedrock / Vertex / GLM backend sends it at
    startup: no `rate_limits` (subscription only), no `cost`, `null` usage fields, a model with only an `id`
    (synthetic values; the daemon must neither fail nor emit NaN, DECISIONS-2026-12-13 "Statusline tolerance").
- **Redacted experiment captures** (`subagents/`): real hook stdin and transcript lines from throwaway `--model haiku`
  experiment sessions in a scratch repo, driven by synthetic prompts. They keep the experiment's real session, agent
  and `tool_use` ids and scratch paths, and the model's short replies; thinking text is redacted and bulky bookkeeping
  lines are dropped. See `subagents/README.md` (about 83 KB in total, kept as contract-test input for the tailer).
