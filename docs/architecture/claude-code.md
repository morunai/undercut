# What Undercut relies on in Claude Code

Checked with Claude Code **2.1.357** on 2026-12-23. The rows marked "by hand" were compared
with its changelog only.

Undercut runs the real Claude Code and reads what it says: its hooks, its status line, its transcripts and, where nothing
else tells, its screen. An update of Claude Code can change any of these. Most of them fail **without an error**: a
thread shows the wrong status, a row is missing. The terminal itself keeps working in every case.

`bun run check:claude` runs the installed Claude Code against a local model, in a home folder, a daemon and a tmux
server of its own. It needs no sign-in, uses no tokens and takes about two minutes. After an update:

1. Run it. What fails names the row below.
2. Read the changelog between the version above and the installed one for the rows marked "by hand".
3. When all is well, raise the version here and `TESTED_CLAUDE_VERSION` in `apps/daemon/src/install/doctor.ts`
   (a test keeps the two equal).

"Check" is the test file in `apps/daemon/test` (`claude-…`), and the id in brackets when a test has one.

## Status and hooks

| What Claude Code does | Where it is read | When it changes | Check |
|---|---|---|---|
| Hook events keep their names and moments: SessionStart, SessionEnd, UserPromptSubmit, Notification, Stop, PreToolUse, PostToolUse, SubagentStart, SubagentStop, PermissionRequest, PreCompact, PostCompact | `hooks/ingest.ts` | Threads stay idle or working for ever | `turns`, `stories` |
| Every payload has `session_id`, `cwd` and `transcript_path` (`<session_id>.jsonl`) | `hooks/payload.ts` | Nothing is linked to its thread | all |
| Stop comes at the end of a turn, not after Esc; a queued prompt starts its turn without a hook | `hooks/ingest.ts`, `threads/needs-input.ts` | Idle too early, or working for ever | `turns`, `stories` |
| A turn that an API error or a usage limit ended gets StopFailure and no Stop (launch settings only, 2.1.152 or newer); `last_assistant_message`, else `error_details` or `error`, says why | `hooks/ingest.ts` | Such a turn is told a second later, from its transcript and screen | `contract` [failure] |
| It also leaves an `isApiErrorMessage` line in the transcript and Claude at its prompt | `transcripts/normalize.ts`, `threads/needs-input.ts` | A failed turn looks like one that was finished and read | `contract` [failure] |
| MessageDisplay brings the text of a reply in parts, numbered from 0 | `hooks/live-text.ts` | Replies no longer stream | `stories` |
| `--settings` adds our hooks to the user's own | `packages/hooks/src/installer.ts` | Undercut hears nothing at all | all (with the user's hooks: by hand) |
| Status line: `model.id`, `effort.level`, `context_window`, `cost.total_cost_usd` | `hooks/statusline.ts` | Meters stay empty or old | `contract` [transcript] |
| Status line: `rate_limits.five_hour`, `.seven_day` with `used_percentage`, `resets_at` | `hooks/statusline.ts` | The last figure stays on screen as if current | **by hand** (needs a subscription) |

## Permissions and questions

| What Claude Code does | Where it is read | When it changes | Check |
|---|---|---|---|
| PermissionRequest waits for our answer while the terminal asks too; `allow`, `deny` with `message` | `permissions/broker.ts` | The phone says Allowed, Claude still waits | `contract` [permission] |
| AskUserQuestion: `questions[]`, answers keyed by the question | `permissions/returned-input.ts` | Claude goes on without the answer | `answers` |
| ExitPlanMode has the plan as text | `permissions/returned-input.ts` | An empty plan is approved | `answers` (the text: by hand) |
| `--dangerously-skip-permissions` | `threads/launch.ts` | Claude does not start | `permissions` |
| A dangerous `rm`, and shell syntax its checks cannot read, ask also then; our `allow` settles it. Its own variable has no effect beside our hook | `threads/claude-settings.ts` | Claude waits though both switches are on | `permissions` |
| An MCP server's question mid-turn sends Notification `elicitation_dialog` | `hooks/ingest.ts`, `threads/needs-input.ts` | The thread looks working while Claude asks | **by hand** |
| A prompt after the turn, "blocked by auto mode" (2.1.347) | not read | The thread looks idle while Claude asks | **by hand**; a known gap |
| Prompts of Claude Code's sandbox (2.1.349, 2.1.354) | not read | The same | **by hand**; a known gap |

## Chat, agents and commands

| What Claude Code does | Where it is read | When it changes | Check |
|---|---|---|---|
| Transcripts in `~/.claude/projects/<folder>/<session>.jsonl`; lines `user`, `assistant`, `system`, `attachment` | `transcripts/paths.ts`, `normalize.ts` | Messages are missing; unknown lines are logged once | `contract` [transcript] |
| Pasted text is wrapped in `<pasted_content>` | `hooks/payload.ts` | Tags show in the chat | `permissions` |
| A compacted chat keeps its older lines | `transcripts/normalize.ts` | The older talk vanishes | `contract` [compact] |
| A fork has `--resume --fork-session --session-id`; `/clear` starts a new session | `threads/launch.ts`, `hooks/ingest.ts` | Forks hang on the wrong thread | `contract` [fork] |
| Agents are the tool `Agent` (once `Task`); results have `status` and `agentId` | `agents/tracker.ts` | No agents in the sidebar, or agents that never end | `contract` [agents] |
| Background commands are `Bash` with `run_in_background`; `backgroundTaskId`, the exit code at the end of the summary | `agents/tracker.ts`, `transcripts/normalize.ts` | No commands in the sidebar, a failure shown as done | `contract` [shells] |
| A command moved to the background later has no such flag | not read | No row; a known gap | **by hand** |
| Workflow agents in `subagents/workflows/<run>`; `background_tasks` lists the run | `agents/tracker.ts` | Its agents all look done, or never end | **by hand** |
| Session names: `custom-title` and `agent-name` lines, `/rename`, `--name` | `threads/session-title.ts` | Titles stop following each other | `stories` (`--name`), else **by hand** |
| `isApiErrorMessage`, and the words of a usage limit | `transcripts/normalize.ts` | "Claude hit an error" instead of "Usage limit reached" | **by hand** |

## The terminal

| What Claude Code does | Where it is read | When it changes | Check |
|---|---|---|---|
| The input box `❯` between two rules, `esc to interrupt`, the words of its dialogs | `tmux/screen.ts` | Sending is refused; a dialog goes unseen | `stories`; screens in `test/fixtures/claude-screens.txt` |
| The working line, `✶ Ideating… (17s · ↓ 1.5k tokens)`, and the done line | `threads/activity.ts` | No timer, a turn that never ends | `turns`, `stories` |
| Keys: Enter queues during a turn, Esc stops, Ctrl+S puts a draft aside, Ctrl+U clears | `tmux/inject.ts` | A prompt stays in the box, a draft is lost | `turns`, `stories` |
| The `/model` picker, its rows, its effort line, `s` for this session only | `tmux/inject.ts` | "The model was not changed" | `stories`, `models` |
| The panels Esc closes (`/status`, `/config`, …) | `tmux/screen.ts` | Sending is refused while one is open | `stories` |
| The folder-trust dialog and its preselected "No" | `tmux/inject.ts` | A new folder's thread just sits there | `contract` [trust] |

## Starting

| What Claude Code does | Where it is read | When it changes | Check |
|---|---|---|---|
| The options Undercut passes; the commands that go past the `claude` wrapper of a terminal | `threads/launch.ts`, `threads/terminal.ts` | Claude does not start, or reads a word wrongly | `contract` [flags], [terminal] |
| `--mcp-config` takes every word up to the next option | `threads/terminal.ts` | A typed prompt is read as a file | `contract` [terminal] |
| MCP tools are named `mcp__ccx__…` | `packages/mcp` | Threads keep their placeholder titles | `contract` [mcp] |
| The process is called `claude`, by its version, or `node … claude-code` | `threads/foreground.ts`, `threads/elsewhere.ts` | "Open elsewhere" misses it | `contract` [terminal]; elsewhere: **by hand** |
| The list of models, from `claude -p` with a control request | `threads/models.ts` | No models to choose from | `models` |
| `claude --version`; the account in `~/.claude.json` | `install/prereqs.ts` | "Not signed in", though it is | **by hand** |
