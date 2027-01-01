# ccx daemon API — what `packages/mcp` relies on

Status: **reconciled with `@ccx/protocol`**. Request/response types come from the generated protocol module
(re-exported by [`src/types.ts`](src/types.ts)); paths come from `ROUTES` / `routePath()`. This file only records
how the MCP client uses them.

## Transport & auth

- Base URL: `$CCX_DAEMON_URL` (set by the daemon in the env of every `claude` it
  launches). It must be loopback `http://127.0.0.1|localhost|[::1]:<port>` with no userinfo, like the hook
  scripts (ADR 0002 D14): anything else is refused before the token is read, so a hostile environment cannot
  send the token off the Mac.
- Every request carries `X-Ccx-Thread-Id: $CCX_THREAD_ID` (`HOOK_HEADERS.threadId`) when it is set, so the
  daemon can record `Thread.spawnedBy` and apply the MCP caps/audit of ADR 0002 D17 to spawns.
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

| Status        | Meaning to the MCP client                                                        |
| ------------- | -------------------------------------------------------------------------------- |
| 401           | token missing or wrong → "daemon rejected the token from <path>"                 |
| 403           | not for this caller, e.g. a thread of another agent → the daemon's own sentence  |
| 404           | thread/project not found (for thread-scoped tools: "could not find thread <id>") |
| 405 / 501     | route not supported by this daemon version                                       |
| other 4xx/5xx | shown as `HTTP <status> for <METHOD> <path>: <message>`                          |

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
Fields read: `Project.{id,name,repoPath,kind}`, `Thread.{id,projectId,title,status,parentThreadId,statusNote,icon}`.

### `GET /v1/threads/:id/transcript` — `ROUTES.transcript` (`TranscriptPage`)

Used by `read_threads`, for any thread. Reads the newest page and, while it holds too little text, up to four more
through `nextCursor`. Shown to Claude: `user` and `assistant_text` messages (cut), and the count and last of the
`tool_use` messages after them. Tool results and thinking are never shown.

### `POST /v1/threads` — existing (SPEC §4.7)

Used by `spawn_thread`.

Request:

```jsonc
{
  "projectId": "p2", // resolved client-side from a name/id/repo dir name
  "title": "Invoice CSV", // single line, ≤ 80 chars
  "kind": "task", // always "task" from MCP
  "prompt": "Add CSV export…", // first user message; daemon delivers it once the TUI is ready
  "worktree": true // repo projects only; omitted for a workspace project (ADR 0003)
}
```

`worktree: true` gives the new thread its own git worktree on a new branch named
after the title. Without it the daemon starts claude in the project's checkout,
where it would share files with the thread that spawned it. A workspace project
(`Project.kind: "workspace"`) refuses a worktree, so the key is left out there and
the thread runs at the workspace root. (Possible later addition, not sent today:
`spawnedByThreadId`, to record which thread asked for the spawn without making it
a fork parent.)

Response `200`/`201`: the created `Thread`, or any object with a `thread` key
(e.g. `{ "project": Project, "thread": Thread }`). Fields read: `id`, `title`,
`status`, `tmuxWindow`, `branch`, `worktreePath`.

### `POST /v1/threads/:id/fork` — existing (SPEC §4.7)

Used by `spawn_fork`. `:id` is `$CCX_THREAD_ID`. The daemon forks the thread's
`activeSessionId` (`claude --resume <id> --fork-session`) into a new thread with
`kind: "fork"` and `parentThreadId: :id`.

Request:

```jsonc
{
  "title": "try Redis", // single line, ≤ 80 chars
  "prompt": "Swap the cache for …" // OPTIONAL; omitted when Claude gives none
}
```

Response `200`/`201`: the new `Thread` (or `{ "thread": Thread }`).

Note: the prompt is sent in the fork request (not via a follow-up
`POST /v1/threads/:id/prompt`) because only the daemon knows when the new TUI is
ready to accept `tmux send-keys`.

### `POST /v1/threads/:id/prompt`

Used by `send_to_thread`. `X-Ccx-Thread-Id` is the thread it is from: the daemon says so above the text, lets a thread
in the middle of a turn read it at its next step, and caps the messages per hour (`429`). `409` while the receiver
waits for the user.

```jsonc
{
  "text": "Add the totals too.",
  "reportBack": true // OPTIONAL, also in POST /v1/threads and …/fork: its last message is sent to the caller, once, together with those of the other threads the caller asked, when none of them works any more
}
```

Response `200`: `{ "ok": true, "delivery": "submitted" | "queued" | "launched" }`.

### `PATCH /v1/threads/:id` — `ROUTES.updateThread` (`UpdateThreadRequest`)

Used by `rename_thread`, `set_status_note` and `set_icon`. Partial update; absent keys are
left unchanged.

Request (one or both keys):

```jsonc
{ "title": "Fix cart rounding" }   // rename_thread: single line, 1–80 chars
{ "statusNote": "running e2e" }    // set_status_note: single line, ≤ 80 chars
{ "statusNote": null }             // set_status_note(""): clear the note
{ "icon": "auth" }                 // set_icon: a kind of work (THREAD_ICON_KINDS)
```

Response `200`: `UpdateThreadResponse` `{ "thread": Thread }`. `404` if the thread does not exist. The daemon emits
`thread.updated` so the desktop/iOS tab title and note update live. `Thread.statusNote` is in the protocol schema.

The daemon sees from `X-Ccx-Thread-Id` that an `icon` comes from Claude. It keeps an icon the user picked and answers
with the thread as it is (`Thread.icon.setBy: "user"`), which `set_icon` reports.

## Limits

- Prompts (`spawn_thread`, `spawn_fork`) are at most **8 KiB of UTF-8**: the daemon passes them to the new claude as
  its first argument (`MAX_LAUNCH_PROMPT_BYTES`, ADR 0002 D17). Longer prompts are refused before any request.
- Titles and notes: single line, ≤ 80 chars.

## Routes not used

`POST /v1/threads/:id/prompt`, `DELETE /v1/threads/:id`, `POST /v1/permissions/:id`
and `WS /v1/events` are not called by the MCP server.
