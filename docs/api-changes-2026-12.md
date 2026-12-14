# Daemon API changes, December 2026

For the macOS and iOS client agents. Everything here is in `packages/protocol` (JSON Schema →
`src/generated/types.ts` and `swift/Protocol.swift`, regenerated). Every route still needs
`Authorization: Bearer <token>`. All additions are backwards compatible for JSON readers (new optional fields),
but **Swift clients must handle the new enum cases** (see "Client checklist").

Feature detection: `GET /v1/health` now lists `capabilities`; a daemon that lacks one of them is older.

| Capability | What it enables |
|---|---|
| `projects.update` | `PATCH /v1/projects/:id` |
| `projects.delete` | `DELETE /v1/projects/:id`, `project.deleted` |
| `thread.activity` | `thread.activity` event, `StateSnapshot.activities` |
| `threads.terminal` | `kind: "terminal"` threads, `Thread.claudeRunning` |
| `threads.takeover` | `Thread.openElsewhere`, `POST /v1/threads/:id/takeover` |
| `setup` | `ccx setup` / `ccx setup --uninstall` |

---

## 1. Projects: rename and delete

### `PATCH /v1/projects/:id` (new)

Rename (display name only; the folder is never touched) and/or pin. Absent keys are unchanged; at least one key.
`name`: 1–200 chars, single line (control characters become spaces, trimmed). A no-op answers the current
project and publishes nothing.

```http
PATCH /v1/projects/prj_01m9tszbfj5sz8cm94f643aaxd
{"name": "Storefront"}
```
```json
{"project": {"id": "prj_01m9tszbfj5sz8cm94f643aaxd", "name": "Storefront", "repoPath": "/Users/me/src/shop",
  "kind": "repo", "createdAt": 1797269728754, "pinned": false}}
```
Errors: 400 `bad_request` (empty/invalid body, unknown key), 404 `not_found`. Publishes `project.updated`.

### `DELETE /v1/projects/:id[?force=true]` (new)

- No threads: deleted, no `force` needed.
- Threads and no `force`: **409 `conflict`**, nothing changes. Ask the user ("Delete N threads too?"), then retry
  with `force=true`.
- `force=true`: every thread is deleted first (forks before their parents), exactly like
  `DELETE /v1/threads/:id` (windows killed, clean + merged ccx worktrees and their branches removed), except that
  a ccx worktree with uncommitted or unmerged work is **kept on disk** with its branch (reported as
  `keptWorktree`) instead of refusing. The project folder itself is never touched. Lanes of a workspace project
  are dropped (`lane.removed`) and their shell windows closed; the worktrees stay.

```json
{
  "projectId": "prj_01m9tszbfj5sz8cm94f643aaxd",
  "threads": [
    {"threadId": "thr_01…child", "windowKilled": true, "worktreeRemoved": false, "branchDeleted": false},
    {"threadId": "thr_01…wt", "windowKilled": true, "worktreeRemoved": false, "branchDeleted": false,
     "keptWorktree": "/Users/me/src/.ccx-worktrees/shop/fix-cart-ab12cd"},
    {"threadId": "thr_01…plain", "windowKilled": true, "worktreeRemoved": false, "branchDeleted": false}
  ]
}
```
Events, in order: one `thread.deleted` per thread, `lane.removed` per lane (workspace projects), then
`project.deleted`.

### `DeleteThreadResponse.keptWorktree` (new, optional)

Only set by a project delete (see above).

### Event `project.deleted` (new)

```json
{"type": "project.deleted", "seq": 812, "ts": 1797269800000, "payload": {"projectId": "prj_01…"}}
```
Drop the project and anything still keyed by it.

### CLI

```
ccx project rename <project> <name> [--json]
ccx project rm <project> [--force] [--json]     # asks on a TTY when the project has threads
```

---

## 2. Working indicator (`thread.activity`)

The daemon reads Claude Code's spinner line from the thread's tmux pane (about once a second, only while the
thread is `working`) so clients can render it like the official Claude app:

- while working: `✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)`
- when the turn ends: `✻ Brewed for 36s` (kept until the next turn starts)

### `ThreadActivity` (new type, `thread.schema.json#/$defs/ThreadActivity`)

| Field | Type | Notes |
|---|---|---|
| `threadId` | string | |
| `state` | `"working"` \| `"done"` | |
| `verb` | string | `Ideating`, `Brewing`, … (`working`), `Brewed`, `Worked`, … (`done`); no ellipsis |
| `glyph` | string? | spinner glyph as shown (`✶ ✻ · ✢ ✳ ✽ *`); cosmetic |
| `elapsedSec` | int? | turn time so far (`working`) or total (`done`) |
| `startedAt` | int? | epoch ms the turn started (`working` only) — tick the timer locally from this |
| `tokens` | int? | `↓ 1.5k tokens` → 1500 |
| `tokensDirection` | `"up"` \| `"down"`? | ↑ / ↓ |
| `text` | string | the raw line, ANSI removed (fallback rendering) |
| `updatedAt` | int | epoch ms of the capture |

Swift: `ThreadActivity` with `threadID`, `elapsedSEC`, `startedAt`, `tokensDirection: TokensDirection?`,
`state: ThreadActivityState`.

### Event `thread.activity` (new)

```json
{"type": "thread.activity", "seq": 901, "ts": 1797270000000, "threadId": "thr_01…",
 "payload": {"threadId": "thr_01…", "activity": {
   "threadId": "thr_01…", "state": "working", "verb": "Ideating", "glyph": "✶", "elapsedSec": 17,
   "startedAt": 1797269983000, "tokens": 1500, "tokensDirection": "down",
   "text": "✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)", "updatedAt": 1797270000000}}}
```
```json
{"type": "thread.activity", "seq": 950, "ts": 1797270036000, "threadId": "thr_01…",
 "payload": {"threadId": "thr_01…", "activity": {"threadId": "thr_01…", "state": "done", "verb": "Brewed",
   "glyph": "✻", "elapsedSec": 36, "text": "✻ Brewed for 36s", "updatedAt": 1797270036000}}}
```
`payload.activity` **absent** = clear the indicator (new turn starting, claude exited, nothing on screen).
Sent only when verb / tokens / elapsed / state change (in practice about once a second per working thread).
Keep a `threadId → ThreadActivity` map; do not store it on `Thread` (it is not part of `thread.updated`).

### `StateSnapshot.activities` (new, optional)

`[ThreadActivity]` — the current indicators at snapshot time (absent from older daemons).

---

## 3. Terminal tabs (`kind: "terminal"`)

A thread whose tab is a normal terminal: the user's login shell in the project folder (or a new worktree), in
tmux like every thread. Typing `claude` there runs the real claude with ccx's hooks and MCP server injected (a
`claude` shim first on PATH, even after the user's rc files), so that claude becomes the thread's session: it
gets `activeSessionId`, transcripts, working/idle/needs_input status, permissions, `thread.activity`, forks.
When claude exits, the shell stays. `claude -p`, `claude mcp …`, `claude --version` etc. pass through untouched.

**Recommended “+” menu:** default action = new terminal tab; keep “New Claude thread” and “New thread in a
worktree”.

| Menu item | Request |
|---|---|
| **+ (default): Terminal** | `POST /v1/threads {"projectId": "…", "kind": "terminal"}` |
| New Claude thread | `POST /v1/threads {"projectId": "…"}` (kind defaults to `task`) |
| New thread in a worktree | `POST /v1/threads {"projectId": "…", "worktree": true}` |
| Terminal in a new worktree | `POST /v1/threads {"projectId": "…", "kind": "terminal", "worktree": true}` |

### `POST /v1/threads` changes

- `kind` accepts `"terminal"` (`NewThreadKind`). Title defaults to "New thread" like the others; rename it
  as usual.
- `prompt` with `kind: "terminal"` → **400** (`terminal threads take no prompt`).
- Response: the usual `{project, thread}` with `thread.kind = "terminal"`, `status: "idle"`.

```http
POST /v1/threads
{"projectId": "prj_01…", "kind": "terminal", "title": "Terminal"}
```
```json
{"project": {"id": "prj_01…", "name": "shop", "repoPath": "/Users/me/src/shop", "kind": "repo",
  "createdAt": 1797269728754, "pinned": false},
 "thread": {"id": "thr_01…", "projectId": "prj_01…", "title": "Terminal", "kind": "terminal",
  "cwd": "/Users/me/src/shop", "worktreePath": "/Users/me/src/shop", "branch": "main",
  "tmuxWindow": "thr_01…", "tmuxWindowId": "@12", "tmuxPaneId": "%31", "status": "idle",
  "sessionIds": [], "pinned": false, "createdAt": 1797269800000, "updatedAt": 1797269800000}}
```

### `Thread.claudeRunning` (new, optional bool)

`terminal` threads only: a claude started in that terminal is running (SessionStart seen, no SessionEnd yet).
Absent = false. Use it to switch the tab between "shell" and "claude" presentation (e.g. show the chat view /
composer only while true).

### Behaviour of terminal threads

| | |
|---|---|
| Terminal (PTY) | `WS /v1/threads/:id/pty` exactly like other threads |
| `POST /v1/threads/:id/prompt` | only while `claudeRunning` is true; otherwise **409** (text would run as a shell command) |
| Status | `idle` with no claude; `working`/`needs_input`/`idle` from hooks while claude runs; back to `idle` when claude exits (not `exited`); `exited` only when the shell itself died |
| `POST /v1/threads/:id/open` | restarts a dead shell; after a tmux crash the shell comes back and resumes the session that was running |
| Fork | `POST /v1/threads/:id/fork` works once a session exists (the fork is a normal claude thread) |
| Delete | same as other threads |

Swift: `ThreadKind.terminal` (and the `NewThreadKind`-style enum used by `CreateThreadRequest`), `claudeRunning: Bool?`.

### CLI

```
ccx thread new <project> <title> --terminal      # or --kind terminal
```

---

## 4. Open elsewhere and Take over

The daemon notices when a thread's claude session is also running in a terminal outside ccx's tmux (Warp,
iTerm, Terminal, VS Code, …): someone ran `claude --resume <id>` there, or the session started there
(unmanaged threads). It inspects the process table every ~10 s and right after SessionStart/SessionEnd hooks.
A process belongs to a thread when its arguments name one of the thread's sessions (`--resume`, `-r`,
`--session-id`) or when its hooks reported that pid (`ccx setup --global-hooks`, needed for a bare `claude -c`).

### `Thread.openElsewhere` (new, optional) — `OpenElsewhere`

| Field | Type | Notes |
|---|---|---|
| `pid` | int | the outside claude (the one on the active session when several) |
| `pids` | [int] | every outside claude process on the thread's sessions |
| `sessionId` | string | session it runs |
| `tty` | string? | e.g. `ttys003` |
| `app` | string? | `Warp`, `iTerm`, `Terminal`, `VS Code`, `Cursor`, `Ghostty`, `kitty`, `Alacritty`, `WezTerm`, `Zed`, `tmux`, `SSH`, or the `.app` name |
| `duplicate` | bool | the same session is open in two places at once (ccx's window **and** outside, or two outside terminals): both append to one transcript — warn |
| `since` | int | epoch ms first seen |

It arrives with ordinary `thread.updated` events (and in snapshots); absent = not open elsewhere.

```json
"openElsewhere": {"pid": 84423, "pids": [84423], "sessionId": "a04413cf-1c16-4f04-8e80-b1ab47ffa1d2",
                  "tty": "ttys008", "app": "Warp", "duplicate": false, "since": 1797270100000}
```

UI suggestion: a banner "Open in Warp (ttys008) · Take over"; when `duplicate` is true: "This session is open
in two places — Take over".

### `POST /v1/threads/:id/takeover` (new)

Ends only the processes in `openElsewhere.pids` that are still the same claude command line (no pid reuse):
SIGTERM, SIGKILL after 3 s, waits until they are gone, then resumes the session in ccx's tmux window (an
unmanaged thread is moved into ccx, like `adopt`). Nothing else is ever signalled.

```json
{"ok": true, "killedPids": [84423],
 "thread": {"id": "thr_01…", "status": "idle", "activeSessionId": "a04413cf-…", "…": "…"}}
```
Errors: 404 unknown thread; **409** `conflict` when the session is not open elsewhere (it also clears a stale
`openElsewhere`) or a process refused to exit. The user loses the outside terminal's claude (its shell stays),
so confirm first.

### CLI

```
ccx thread takeover <thread> [--json]     # asks on a TTY, showing pid/app/tty
```

---

## 5. Zero-command install, self-contained binary, health

### Self-contained binary

`scripts/build-daemon-binary.sh [--out <path>] [--target bun-darwin-arm64|bun-darwin-x64]` →
**`dist/ccxd`** (~100 MB, `bun build --compile`). One file: daemon, CLI, MCP server (`ccxd mcp`), hook
scripts and JSON schemas embedded. Prints `{"version":"0.2.0","build":"<git describe>"}`. Bundle it as
`Contents/Resources/ccxd` (sign it with the app).

### `ccx setup` (new) — what the app runs silently

```sh
"$APP/Contents/Resources/ccxd" setup --json     # first launch, and whenever health says the daemon is stale
```

Idempotent; each run only changes what is missing or stale:

1. copies the binary to `~/.ccx/bin/ccx` (atomic replace; `$CCX_HOME` if set),
2. writes the hook scripts to `~/.ccx/hooks/` (the daemon writes `launch-settings.json` / `mcp.json` itself,
   pointing at them and at `~/.ccx/bin/ccx mcp`),
3. links `ccx` into the first writable of `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin` (never replaces a
   `ccx` that is not ccx's),
4. writes `~/Library/LaunchAgents/dev.ccx.daemon.plist` (`~/.ccx/bin/ccx daemon`, KeepAlive,
   AbandonProcessGroup, PATH with the dirs of claude/tmux/git) and loads it: `bootstrap` when not loaded,
   `bootout`+`bootstrap` when the plist changed, `kickstart -k` when the binary changed or the running daemon
   reports another version/build,
5. waits (≤15 s) until `GET /v1/health` answers with this binary's version and build.

Options: `--no-start` (files only), `--global-hooks` (also add ccx's hooks to Claude Code's user settings, so
sessions started outside ccx are listed and `claude -c` elsewhere is detected; **off by default**, offer it as a
setting), `--bin-dir <dir>`, `--json`. Exit code 0 when `ok`.

```json
{
  "ok": true, "version": "0.2.0", "build": "8740614",
  "executable": {"path": "/Users/me/.ccx/bin/ccx", "status": "created"},
  "hooksDir": "/Users/me/.ccx/hooks",
  "cli": {"path": "/Users/me/.local/bin/ccx", "target": "/Users/me/.ccx/bin/ccx", "status": "created", "onPath": true},
  "launchAgent": {"path": "/Users/me/Library/LaunchAgents/dev.ccx.daemon.plist", "status": "created", "action": "bootstrap"},
  "daemon": {"url": "http://127.0.0.1:47800", "healthy": true, "version": "0.2.0", "build": "8740614", "pid": 4242},
  "notes": []
}
```
`status` values: `created`, `updated`, `unchanged`, `removed`, `skipped`, `conflict`, `failed`.
`launchAgent.action`: `bootstrap`, `reload`, `kickstart`, `none`, `skipped`.
`globalHooks: {"status": "updated", "changes": 13}` appears with `--global-hooks`.
If a daemon **not** started by launchd (e.g. `ccx daemon` in a terminal) already serves the port, setup does not
touch it: `ok: false`, a note says so, `launchAgent.action: "none"`.

### `ccx setup --uninstall [--json]` (new)

Unloads and removes the LaunchAgent, the `ccx` link, `~/.ccx/bin/ccx`, the hook scripts, the terminal shim and
the global hooks (when present). Keeps `~/.ccx` data (database, token, logs) and never touches tmux or running
claude sessions.

```json
{"ok": true, "launchAgent": "removed", "executable": "removed", "cli": "removed", "hooksDir": "removed",
 "globalHooks": "unchanged", "notes": ["kept /Users/me/.ccx data (ccx.db, token, logs); tmux and running claude sessions are untouched"]}
```

### `GET /v1/health` (changed: new optional fields)

```json
{"ok": true, "version": "0.2.0", "pid": 4242, "startedAt": 1797269717015,
 "build": "8740614", "executable": "/Users/me/.ccx/bin/ccx",
 "capabilities": ["projects.update", "projects.delete", "thread.activity", "threads.terminal", "threads.takeover", "setup"]}
```
Answered before recovery finishes (liveness). Needs the token (`~/.ccx/token`). **Upgrade rule for the app:**
if health fails, or `version`/`build` differ from `ccxd version --json` of the bundled binary, run
`ccxd setup --json`.

### Other CLI

```
ccx version --json     # {"version":"0.2.0","build":"8740614"}   (plain `ccx version` unchanged)
ccx mcp                # the stdio MCP server (what mcp.json runs for the binary)
```

---

## Client checklist

- **Swift exhaustive switches**: `EventType` gained `.projectDeleted` and `.threadActivity`; `ThreadKind` gained
  `.terminal`. `apps/ios/Ccx/Data/DaemonClient.swift` (`DaemonEvent.init(event:)`) switches over every
  `EventType` and will not compile until it handles them (map `projectDeleted` → remove the project,
  `threadActivity` → update the activity map; or `default: return nil`). This file was left untouched because
  another agent is editing the iOS app.
- Merged Swift payload (`EventPayload`) gained `projectID` (project.deleted) and `activity` (thread.activity).
- TypeScript: `EVENT_TYPES` includes `project.deleted` and `thread.activity`; `EventOf<"thread.activity">`.
- New request/response types: `UpdateProjectRequest`, `UpdateProjectResponse`, `DeleteProjectResponse`,
  `TakeoverResponse`, `ThreadActivity`, `ThreadActivityState`, `OpenElsewhere`; `HealthResponse` has
  `build`, `executable`, `capabilities`.
- Routes (`ROUTES` in `packages/protocol/src/routes.ts`): `updateProject`, `deleteProject`, `takeoverThread`.
