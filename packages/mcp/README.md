# @ccx/mcp — ccx MCP server

A stdio [MCP](https://modelcontextprotocol.io) server that lets Claude Code drive
the ccx shell around it (SPEC §4.5): rename its own tab, fork itself into a nested
tab, start new threads, list threads, read where they are, and show a status note.

It is spawned by `claude` and talks to the ccx daemon over HTTP. It holds no state.

## Tools

| Tool              | Input                                                                                        | Daemon call                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `rename_thread`   | `title` (1–80 chars)                                                                         | `PATCH /v1/threads/$CCX_THREAD_ID {title}`                                                       |
| `set_status_note` | `note` (≤ 80 chars, `""` clears)                                                             | `PATCH /v1/threads/$CCX_THREAD_ID {statusNote}`                                                  |
| `set_icon`        | `icon` (a kind of work, `THREAD_ICON_KINDS`)                                                 | `PATCH /v1/threads/$CCX_THREAD_ID {icon}`; an icon the user picked stays                         |
| `spawn_fork`      | `name` (1–80), `prompt?`                                                                     | `POST /v1/threads/$CCX_THREAD_ID/fork {title, prompt?}`                                          |
| `spawn_thread`    | `project?` (name, id or repo dir name; defaults to current), `title`, `prompt`, `top_level?` | `GET /v1/state` → `POST /v1/threads` (`worktree: true` unless the project is a workspace)        |
| `send_to_thread`  | `thread` (id), `message`, `report_back?` (default true)                                      | `GET /v1/state` → `POST /v1/threads/:id/prompt {text, reportBack?}`                              |
| `list_threads`    | `project?`                                                                                   | `GET /v1/state` → compact text tree                                                              |
| `read_threads`    | `threads` (1–10 ids or titles), `messages?` (1–20, default 3)                                | `GET /v1/state` → `GET /v1/threads/:id/transcript` for each → the end of each conversation       |
| `rename_branch`   | `name` (git branch name)                                                                     | `POST /v1/threads/$CCX_THREAD_ID/rename-branch {name}`                                           |
| `set_group`       | `name` (≤ 100 chars, `""` ungroups; created when the project has none)                       | `GET /v1/state` → `POST /v1/projects/:id/groups`? → `PATCH /v1/threads/$CCX_THREAD_ID {groupId}` |

`spawn_thread`, `spawn_fork` with a prompt and `send_to_thread` take `report_back` (default true): its last
message arrives in the calling thread, once. The reports of all threads it asked come together, in one message, when none
of them works any more. A thread started with `spawn_thread` is nested under the calling one, unless `top_level` is true or it
is in another project. The tools for threads are for when the user asks for a thread; Claude's own subagents do the rest.

Request/response shapes: [API_CONTRACT.md](API_CONTRACT.md).

Example `list_threads` output:

```
my-app (id p1) — /src/my-app
  - feat-auth [working] (id t1) ← you
    ↳ try Redis [needs input] (id t2) · note: waiting on CI
  - fix-cart [done] (id t3)
```

## Environment

| Variable             | Set by                              | Meaning                                                                           |
| -------------------- | ----------------------------------- | --------------------------------------------------------------------------------- |
| `CCX_THREAD_ID`      | daemon, on the `claude` it launches | current thread; required by `rename_thread`, `set_status_note`, `spawn_fork`, …   |
| `CCX_DAEMON_URL`     | daemon                              | base URL of the daemon API; loopback `http` only (the token never leaves the Mac) |
| `CCX_HOME`           | optional                            | directory holding `token` (default `~/.ccx`)                                      |
| `CCX_MCP_TIMEOUT_MS` | optional                            | override request timeouts (defaults 5 s; 30 s for spawns)                         |

The bearer token is read from `$CCX_HOME/token` on every call and is never
logged or echoed in tool results.

Outside a ccx-managed session (no `CCX_THREAD_ID`), the server still starts and
lists its tools, but thread-scoped tools return an error explaining they only
work inside ccx sessions. `list_threads` and `spawn_thread` with an explicit
`project` still work if the daemon is reachable. If the daemon is down or slow,
calls fail fast with a clear error; they never hang.

## Registering with Claude Code

> Documentation only — the ccx installer / daemon does this. Do not hand-edit `~/.claude.json`.

Paths below assume the repo is at `~/Desktop/Undercut`; adjust to your checkout.

`ccx install --apply` writes `$CCX_HOME/mcp.json` and the daemon passes it to every claude it launches with
`--mcp-config` (ADR 0001 D33). ccx never runs `claude mcp add` and never edits `~/.claude.json`, so sessions started
in a plain terminal have no ccx tools (that is why the CLAUDE.md line is conditional, Q14). The file:

```json
{
  "mcpServers": {
    "ccx": {
      "command": "/abs/path/to/bun",
      "args": [
        "--cwd=/Users/you/Desktop/Undercut/packages/mcp",
        "--no-env-file",
        "run",
        "/Users/you/Desktop/Undercut/packages/mcp/src/index.ts"
      ]
    }
  }
}
```

`claude` passes its environment (including `CCX_THREAD_ID` and `CCX_DAEMON_URL`) to the stdio server; the file holds
no token and no env.

Keep `--cwd` and `--no-env-file`. `claude` starts MCP servers in the session's
working directory (the thread's worktree), and Bun otherwise reads that
project's `bunfig.toml` and `.env`. A `preload` script that prints to stdout
would corrupt the MCP stream, and a `.env` could change `CCX_HOME`. A test
checks this ("launch isolation").

### Global `CLAUDE.md` line (SPEC §4.5)

`ccx install` adds this to `~/.claude/CLAUDE.md` (Q14 wording):

```
If the `rename_thread` tool is available, call it with a short title after you understand the task.
```

## Development

```sh
bun install
bun test          # fake daemon + real stdio MCP client
bun run typecheck
```

`src/types.ts` re-exports the generated `@ccx/protocol` types; this package is a workspace member, so the root
`bun run typecheck` / `bun run test` cover it.
