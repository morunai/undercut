# ccx daemon API — what `packages/mcp` relies on

Status: **proposal from the MCP track (M3)**. The daemon (`apps/daemon`) and
`packages/protocol` were built concurrently; the integrator should reconcile this
file with the protocol schema and then delete or shrink it. Types referenced
below are the SPEC §3 shapes mirrored in [`src/types.ts`](src/types.ts).

## Transport & auth

- Base URL: `$CCX_DAEMON_URL` (set by the daemon in the env of every `claude` it
  launches; must be `http:`/`https:`). Paths below are appended to it.
- Every request carries `Authorization: Bearer <token>`, where `<token>` is the
  trimmed contents of `$CCX_HOME/token` (default `~/.ccx/token`). The file is read
  on every request, so a rotated token is picked up without restarting `claude`.
- Requests with a body send `Content-Type: application/json`. All responses are
  expected to be JSON. Redirects are treated as errors.
- A 2xx answer to a write (POST/PATCH) counts as success even if its body has no
  recognizable `Thread` (e.g. `{ "ok": true }`), so Claude never retries a spawn
  that actually happened. Including the `Thread` is still preferred: its id is
  shown to Claude.
- If a POST times out, Claude is told to check `list_threads` before retrying,
  because the daemon may still finish creating the thread.
- Timeouts (client side, covering connect + full body read):
  - `GET /v1/state`, `PATCH /v1/threads/:id`: **5 s**
  - `POST /v1/threads`, `POST /v1/threads/:id/fork`: **30 s** (worktree + tmux window creation)
  - `CCX_MCP_TIMEOUT_MS=<n>` overrides both (used by tests).

## Error responses

Any non-2xx is surfaced to Claude as a tool error. The client extracts a message
from the first of these that matches, so the daemon should use the first form:

```jsonc
{ "error": { "code": "not_found", "message": "no thread t9" } }   // preferred
{ "error": "no thread t9" }
{ "message": "no thread t9" }
```

Status mapping the client cares about:

| Status | Meaning to the MCP client |
|---|---|
| 401 / 403 | token missing or wrong → "daemon rejected the token from <path>" |
| 404 | thread/project not found (for thread-scoped tools: "could not find thread <id>") |
| 405 / 501 | route not supported by this daemon version |
| other 4xx/5xx | shown as `HTTP <status> for <METHOD> <path>: <message>` |

## Routes

### `GET /v1/state` — existing (SPEC §4.7)

Used by `list_threads` and `spawn_thread` (project resolution).

Response `200`:

```jsonc
{
  "projects": [ Project, ... ],
  "threads":  [ Thread, ... ]
  // any other keys (agents, statuslines, ...) are ignored
}
```

`{ "state": { "projects": [...], "threads": [...] } }` is also accepted.
Fields read: `Project.{id,name,repoPath}`, `Thread.{id,projectId,title,status,parentThreadId,statusNote}`.

### `POST /v1/threads` — existing (SPEC §4.7)

Used by `spawn_thread`.

Request:

```jsonc
{
  "projectId": "p2",            // resolved client-side from a name/id/repo dir name
  "title": "Invoice CSV",       // single line, ≤ 80 chars
  "kind": "task",               // always "task" from MCP
  "prompt": "Add CSV export…"   // first user message; daemon delivers it once the TUI is ready
}
```

Only SPEC §4.7 fields are sent, so a daemon that rejects unknown request keys
(`additionalProperties: false`) still accepts it. (Possible later addition, not
sent today: `spawnedByThreadId`, to record which thread asked for the spawn
without making it a fork parent.)

Response `200`/`201`: the created `Thread`, or any object with a `thread` key
(e.g. `{ "project": Project, "thread": Thread }`). Fields read: `id`, `title`,
`status`, `tmuxWindow`, `branch`.

### `POST /v1/threads/:id/fork` — existing (SPEC §4.7)

Used by `spawn_fork`. `:id` is `$CCX_THREAD_ID`. The daemon forks the thread's
`activeSessionId` (`claude --resume <id> --fork-session`) into a new thread with
`kind: "fork"` and `parentThreadId: :id`.

Request:

```jsonc
{
  "title": "try Redis",              // single line, ≤ 80 chars
  "prompt": "Swap the cache for …"   // OPTIONAL; omitted when Claude gives none
}
```

Response `200`/`201`: the new `Thread` (or `{ "thread": Thread }`).

Note: the prompt is sent in the fork request (not via a follow-up
`POST /v1/threads/:id/prompt`) because only the daemon knows when the new TUI is
ready to accept `tmux send-keys`.

### `PATCH /v1/threads/:id` — **NEW, proposed by this package**

Used by `rename_thread` and `set_status_note`. Partial update; absent keys are
left unchanged.

Request (one or both keys):

```jsonc
{ "title": "Fix cart rounding" }   // rename_thread: single line, 1–80 chars
{ "statusNote": "running e2e" }    // set_status_note: single line, ≤ 80 chars
{ "statusNote": null }             // set_status_note(""): clear the note
```

Response `200`: the updated `Thread` (or `{ "thread": Thread }`).
`404` if the thread does not exist.

The daemon should emit a WebSocket `Event` (e.g. `type: "thread.updated"`) so the
desktop/iOS tab title and note update live.

## Proposed data-model addition (SPEC §3)

```
Thread { …, statusNote?: string | null }   // ≤ 80 chars, single line; shown under the tab title
```

## Routes not used

`POST /v1/threads/:id/prompt`, `DELETE /v1/threads/:id`, `POST /v1/permissions/:id`
and `WS /v1/events` are not called by the MCP server.
