# Transcript fixtures (synthetic)

Synthetic Claude Code 2.1.346-shaped transcripts for the daemon's transcripts/ and agents/ tests. Every line was
written by hand (generator kept out of the repo); no content comes from real sessions. Home paths are `/Users/USER`.
`projects/-private-tmp-subagents-repo1/` is a verbatim copy of the redacted M0 capture in
`fixtures/poc/subagents/projects/SLUG/` (see its README).

Copy `projects/` into a temp dir and point `CCX_CLAUDE_PROJECTS_DIR` (or `projectsDir`) at it.

| Path | Covers |
|---|---|
| `-Users-USER-src-demo/b000…01.jsonl` | user/assistant/thinking/tool_use/tool_result, image, turn_duration, hidden stop_hook_summary, Esc-Esc rewind (abandoned branch `b-u2`/`b-a2`), malformed line, unknown type and system subtype, local command, meta caveat, peer agent-message, API error, titles, literal `<task-notification>` in api-request-shape / prompt_snapshot (must be ignored, D22) |
| `-Users-USER-src-demo/c000…01.jsonl` | `/compact` in place: compact_boundary (`parentUuid:null`, `logicalParentUuid`) + isCompactSummary line (D7 splice) |
| `-Users-USER-src-demo-lineage/1000…01.jsonl` | parent P (keeps going after the forks) |
| `-Users-USER-src-demo-wt-fork/…f1.jsonl` | `--fork-session` from another worktree (other project dir), derived-from fork |
| `-Users-USER-src-demo-lineage/…f2.jsonl` | sibling fork, then compacted (self `compact` entry) |
| `-Users-USER-src-demo-lineage/…fc.jsonl` | fork of the compacted F2: starts at F2's compact_boundary, inherits `{F2, compact}`, lists the grandparent; entry order differs between its two derived-from records |
| `-Users-USER-src-demo-lineage/…b1.jsonl` | TUI `/branch`: derived-from fork + branch, forkedFrom markers |
| `-Users-USER-src-demo-lineage/…c1.jsonl` | `/clear` inside the branch: derived-from [clear BR, fork P, branch P] → parent BR via clear |
| `-Users-USER-src-demo-lineage/…bb.jsonl` | TUI `/fork` background session (via background) |
| `-Users-USER-src-demo-lineage/…a1.jsonl`, `…a2.jsonl` | sibling forks of P with no derived-from (D5.2 fallback, tie broken by birth time) |
| `-Users-USER-unrelated/memory/` | project dir without jsonl (D2) |
| `-Users-USER-src-demo-agents/d000…01*` | `toolUseResult.status:"forked"` (Q16), killed background shell via queued_command + user notification, foreground Agent `completed`, nested Agent call in a subagent file, workflow agent without toolUseId under `workflows/wf_0001/` with `finished:true` |
| `-private-tmp-subagents-repo1/` | redacted real capture: async Agent + background Bash, notifications in queue-operation and user lines |
| `tasks/*.output` | shell trailers: exit 0, exit 2, killed, still running |
