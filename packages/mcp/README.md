# @ccx/mcp — ccx MCP server

A stdio [MCP](https://modelcontextprotocol.io) server that lets Claude Code drive
the ccx shell around it (SPEC §4.5): rename its own tab, fork itself into a nested
tab, start new threads, list threads, and show a status note.

It is spawned by `claude` and talks to the ccx daemon over HTTP. It holds no state.

## Tools

| Tool | Input | Daemon call |
|---|---|---|
| `rename_thread` | `title` (1–80 chars) | `PATCH /v1/threads/$CCX_THREAD_ID {title}` |
| `set_status_note` | `note` (≤ 80 chars, `""` clears) | `PATCH /v1/threads/$CCX_THREAD_ID {statusNote}` |
| `spawn_fork` | `name` (1–80), `prompt?` | `POST /v1/threads/$CCX_THREAD_ID/fork {title, prompt?}` |
| `spawn_thread` | `project?` (name, id or repo dir name; defaults to current), `title`, `prompt` | `GET /v1/state` → `POST /v1/threads` |
| `list_threads` | `project?` | `GET /v1/state` → compact text tree |

Request/response shapes: [API_CONTRACT.md](API_CONTRACT.md).

Example `list_threads` output:

```
my-app (id p1) — /src/my-app
  - feat-auth [working] (id t1) ← you
    ↳ try Redis [needs input] (id t2) · note: waiting on CI
  - fix-cart [done] (id t3)
```

## Environment

| Variable | Set by | Meaning |
|---|---|---|
| `CCX_THREAD_ID` | daemon, on the `claude` it launches | current thread; required by `rename_thread`, `set_status_note`, `spawn_fork` |
| `CCX_DAEMON_URL` | daemon | base URL of the daemon API |
| `CCX_HOME` | optional | directory holding `token` (default `~/.ccx`) |
| `CCX_MCP_TIMEOUT_MS` | optional | override request timeouts (defaults 5 s; 30 s for spawns) |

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

**Option A — per launch (what the daemon should do).** Pass an MCP config when
starting `claude` in a thread's tmux window. `claude` passes its environment
(including `CCX_THREAD_ID` and `CCX_DAEMON_URL`) to stdio servers it spawns.

```json
{
  "mcpServers": {
    "ccx": {
      "type": "stdio",
      "command": "bun",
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

```sh
CCX_THREAD_ID=t1 CCX_DAEMON_URL=http://127.0.0.1:<port> \
  claude --mcp-config /path/to/ccx-mcp.json   # or the JSON inline
```

**Option B — once, user scope.** Makes the tools available in every session; they
degrade gracefully outside ccx (see above).

```sh
claude mcp add --scope user ccx -- \
  bun --cwd=/Users/you/Desktop/Undercut/packages/mcp --no-env-file run /Users/you/Desktop/Undercut/packages/mcp/src/index.ts
```

Keep `--cwd` and `--no-env-file`. `claude` starts MCP servers in the session's
working directory (the thread's worktree), and Bun otherwise reads that
project's `bunfig.toml` and `.env`. A `preload` script that prints to stdout
would corrupt the MCP stream, and a `.env` could change `CCX_HOME`. A test
checks this ("launch isolation").

### Global `CLAUDE.md` line (SPEC §4.5)

Add to `~/.claude/CLAUDE.md`:

```
After you understand the task, call `rename_thread` with a short title.
```

## Development

```sh
bun install
bun test          # fake daemon + real stdio MCP client
bun run typecheck
```

`src/types.ts` is a **temporary** hand mirror of SPEC §3; swap it for the
`packages/protocol` generated types when they land (turn it into a one-line re-export).
