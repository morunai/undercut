# What Undercut relies on in Codex

Checked with Codex **0.177.4** on 2026-12-27. Older than 0.177.0 is refused with a sentence that says so. The rows
marked "by hand" need a real account or have no test.

How it works is in [daemon.md](daemon.md#codex-threads). In short: a thread runs the real Codex terminal and its own
`codex app-server`; the daemon is a second client of that server. Part of that protocol is marked experimental by Codex,
so an update can change it. When the daemon cannot follow a Codex any more, its terminal keeps working, and the thread
says so.

`bun run check:codex` runs the installed Codex against a local model, with a `CODEX_HOME`, a daemon and a tmux server of
its own. `bun run check:handoff` does the same with Claude Code and Codex together. Neither needs a sign-in or uses
tokens. After an update:

1. Run both. What fails names the row below.
2. Read the changelog of Codex for the rows marked "by hand".
3. When all is well, raise the version here and `TESTED_CODEX_VERSION` in `apps/daemon/src/install/doctor.ts`
   (a test keeps the two equal).

"Check" is the test file in `apps/daemon/test` (`codex-…`), and the id in brackets when a test has one.

## Launch and end

| What Codex does | Where it is read | When it changes | Check |
|---|---|---|---|
| `codex app-server --listen unix://…` and `codex --remote unix://… -C <folder>`, with `resume <id>`, `fork <id>` or a prompt after `--` | `codex/launch.ts` | No Codex thread starts | `contract` [launch], `sessions` |
| `-c mcp_servers.…` works on the server's command line | `codex/launch.ts` | Codex has no `ccx` tools | `contract` [tools] |
| `codex login status` and `account/read` tell whether it is signed in | `install/prereqs.ts`, `codex/link.ts` | Undercut offers a Codex that cannot start, or none | `contract` [ready]; with an account **by hand** |
| The server ends with its window; in the middle of a turn it finishes that first | `codex/links.ts` | A command goes on after its thread was deleted | `contract` [end] |
| Questions about the folder, a model or an account come before any conversation is open | `codex/link.ts` | The thread looks idle while Codex waits | `contract`, `turns`; the account **by hand** |

## Status and chat

| What Codex does | Where it is read | When it changes | Check |
|---|---|---|---|
| `turn/started`, `turn/completed` with `completed`, `interrupted` or `failed` | `codex/link.ts` | Threads stay idle or working for ever | `turns` [status], [stop] |
| A usage limit is a failed turn with its words | `codex/translate.ts` | No card with "Continue in Claude…" | `turns`; a real limit **by hand** |
| `error` with `willRetry` is not the end | `codex/translate.ts` | A short network fault looks like a failure | `turns` |
| Items have stable ids: messages, commands, patches, tools, plans | `codex/translate.ts`, `codex/history.ts` | Messages twice or missing | `turns` [chat] |
| `item/agentMessage/delta` brings a reply in parts | `codex/link.ts` | Replies no longer stream | `turns` [chat] |
| `thread/started` for `/new` and `/fork`; `thread/goal/*` for a conversation that is shown again | `codex/link.ts` | The chat shows another conversation than the terminal | `turns` [session], `sessions` [session] |
| `thread/turns/list` gives everything after a time without the daemon | `codex/link.ts` | A gap in the chat | `turns` |
| Limits of the account, with the length of their window | `codex/link.ts` | Meters stay empty | `sessions` [model]; real figures **by hand** |

## Prompts and answers

| What Codex does | Where it is read | When it changes | Check |
|---|---|---|---|
| `turn/start`, `turn/steer`, `turn/interrupt`; a message keeps its `clientUserMessageId` | `codex/link.ts` | Prompts are refused or run twice | `turns` [prompt], [stop] |
| A message sent into a turn cuts off the reply that is being written | `codex/link.ts` | Nothing bad: it is only held back longer than needed | `turns` [prompt] |
| Requests for a command, a patch, a tool or an answer go to every client; the first answer counts | `codex/ask.ts` | No card, or one that stays | `answers` [approval], [question] |
| "Implement this plan?" is drawn by the terminal alone, and Esc closes it | `codex/screen.ts` | A plan is implemented twice | `answers` [plan] |
| `model/list` with the effort levels of each model, `thread/settings/update` | `codex/models.ts` | The model menu is empty | `sessions` [model] |
