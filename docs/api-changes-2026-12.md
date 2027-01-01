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
| `folderAccess` | `HealthResponse.folderAccess`, `POST /v1/folder-access` (§6) |
| `pairing` … | see "QA round" below (capabilities added Dec 15) |
| `groups` | thread groups (§10) |
| `terminals`, `pty.autoSize` | child terminals, automatic size control (§11) |
| `thread.pendingInput` | `Thread.pendingInput`, needs_input recomputed from the screen (§12) |
| `files` | `GET /v1/fs/list`, `/v1/fs/stat`, `/v1/fs/file`, `POST /v1/uploads` (§13) |
| `transcript.partial` | a reply's text while Claude writes it (§14) |
| `thread.unread` | what finished and was not read yet, shared by all apps (§15) |
| `pullRequests` | `thread.pullRequests` event, `StateSnapshot.pullRequests` (§16) |
| `thread.interrupt` | prompts while Claude works, `POST /v1/threads/:id/interrupt` ("Prompts while Claude works") |
| `thread.viewAgent` | `POST /v1/threads/:id/view-agent` `{"agentId"?}`: the terminal shows that running subagent, or Claude itself without one; 409 when it cannot get there |
| `thread.changes` | `GET /v1/threads/:id/changes` (§17) |
| `thread.folder` | `GET /v1/threads/:id/folder` → `{threadId, folder?}`: where the program in the thread's terminal works now, which the paths Claude prints are relative to; no `folder` when nothing runs |
| `thread.model` | `GET /v1/models`, `POST /v1/threads/:id/model`, `Statusline.modelId` and `effort` ("Model and effort") |
| `agents.codex` | threads that run Codex: `Thread.agent`, `CreateThreadRequest.agent`, `GET /v1/agents` ("Threads of another agent") |
| `thread.handoff` | give a thread to another agent: `GET` and `POST /v1/threads/:id/handoff`, `…/undo` ("Handoff") |
| `thread.waits` | `thread.waits` event, `StateSnapshot.waits` ("What a thread waits for") |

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

### Worktree ownership: `Thread.ownsWorktree`, `Thread.ownsBranch` (new, optional)

Deleting a thread (or a project with `force`) removes a worktree / branch **only when ccx created it for that
thread** (`worktree: true` on create or fork). These flags are that evidence, persisted. A folder an outside
session was adopted into (even a real linked git worktree of the repo), the repository itself, and anything a
user made are never removed. When the owner is deleted while a fork still uses the same worktree, the fork
becomes the owner. Existing rows (store migrations v7/v8): ownership only where the names prove ccx made it: the
folder is named `<slug>-<last 6 characters of the thread id>` (what ccx creates), and the branch is owned when it
is `ccx/<that folder name>`. A folder's location alone proves nothing (a user's own checkout under
`.ccx-worktrees/` stays theirs); v8 re-derives the rows an earlier v7 marked by location. **Changed (Dec 15):**
deleting removes an owned worktree only while it is still the checkout ccx made: a linked worktree of the
repository with the recorded branch checked out. Anything else there now (the branch was switched, the folder
replaced) is kept with its branch, also with `force`, and reported as `keptWorktree`. **Changed again (Dec 15, §8):** ownership is a persisted
record (store v13: the branch ccx created, by its current name, and its creation commit), `Thread.branch` follows
switches and renames, and deletes take explicit choices (`removeWorktree` / `deleteBranch` / `discardChanges`).

### `DeleteThreadResponse.keptWorktree` (new, optional)

Set by a project delete (work kept, see above), and by any delete that kept an owned worktree because it is no
longer the checkout ccx made.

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
Sent when the verb, the tokens or the state change, or when the elapsed time no longer fits `startedAt` (the Mac slept);
not for every second that passes: tick the timer locally from `startedAt`. `StateSnapshot.activities` always has the
latest reading.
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

- `kind` accepts `"terminal"` (`NewThreadKind`). Title defaults to "Terminal" (numbered, and replaced by the tab's
  job title, see §Q8); rename it as usual.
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
composer only while true). It stays true while that claude is suspended (`^Z`) or behind another job: it is
cleared only by SessionEnd, the shell dying, or when no claude process is left on the tab's terminal at all.

### Behaviour of terminal threads

| | |
|---|---|
| Terminal (PTY) | `WS /v1/threads/:id/pty` exactly like other threads |
| `POST /v1/threads/:id/prompt` | only while `claudeRunning` is true **and the thread's own claude is the tab's foreground job** (the claude whose hooks reported the thread's active session; without a hook report, the only claude in the foreground). Checked before the paste, again immediately before the text reaches the pane, and before Enter. Otherwise **409**, nothing typed (a suspended claude: "bring it back with `fg`"; the next prompt checks again) |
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
A process belongs to a thread when it **writes** one of the thread's sessions: the session its hooks reported for
that pid wins (`ccx setup --global-hooks`, needed for a bare `claude -c`); otherwise its arguments (`--resume`,
`-r`, `--session-id`). `claude --resume A --fork-session [--session-id B]` writes B (or a new session), never A,
so taking over A never ends an independent fork.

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
| `processes` | [`ProcessIdentity`] | `{pid, started, sessionId}` for every pid; `started` is the process start time as `ps -o lstart` prints it (opaque, `""` when the process table did not report it: such a process cannot be taken over); `sessionId` (**new, Dec 15**) the session that process writes. **Send these back to take over, unchanged.** |

It arrives with ordinary `thread.updated` events (and in snapshots); absent = not open elsewhere.

```json
"openElsewhere": {"pid": 84423, "pids": [84423], "sessionId": "a04413cf-1c16-4f04-8e80-b1ab47ffa1d2",
                  "tty": "ttys008", "app": "Warp", "duplicate": false, "since": 1797270100000}
```

UI suggestion: a banner "Open in Warp (ttys008) · Take over"; when `duplicate` is true: "This session is open
in two places — Take over".

While `openElsewhere` is set, ccx never starts a second writer of that session: `POST …/open`, a prompt to a
dormant/exited thread and pinned-thread recovery answer **409** / skip it, and the window's lazy placeholder is
*held* (tmux option `@ccx_hold`), so attaching a terminal view or switching tabs does not release it either. The
view shows the placeholder until the user takes over (or the outside claude exits: the next scan clears
`openElsewhere` and frees the hold).

### `POST /v1/threads/:id/takeover` (new) — body `TakeoverRequest` (required)

```json
{"processes": [{"pid": 84423, "started": "Tue Dec 15 01:23:45 2026", "sessionId": "a04413cf-1c16-4f04-8e80-b1ab47ffa1d2"}]}
```
Exactly `openElsewhere.processes` as shown to the user, **including each `sessionId`** (Dec 15: a request item
without `sessionId` or `started` is **400**). The daemon re-detects and answers **409** if that set changed: a
process appeared, exited, a pid was reused, or a confirmed process now writes another session (claude can switch
sessions without changing pid, start time or arguments); the refreshed `openElsewhere` arrives in a
`thread.updated` event: show it and ask again. It also checks first that the destination can resume the session:
its folder is accessible (else **503** `unavailable`, see §6) and exists, and a **terminal tab** must be idle at its
shell prompt (its own shell, nothing in the foreground; a program running there, also one the shell `exec`ed,
→ 409). Nothing is signalled when any of this fails. Right before signalling, every confirmed process is checked
once more (same process, same session; a change → 409, nothing signalled). Then: SIGTERM, SIGKILL after 3 s
(re-checked right before); a process that changes while exiting → 409, nothing resumed. Once they are gone every
writer is detected again: another claude on the session now → 409, nothing resumed, the placeholder stays held.
Then it resumes the session: a claude thread's window opens as usual, a terminal tab gets a fresh login shell that
runs `claude --resume <session>` (zsh/bash from ccx's startup files; fish and other shells via a `/bin/sh` wrapper
that runs claude, then the shell), verified: that claude's `SessionStart` must arrive and it must be the tab's
foreground job; an unmanaged thread is moved into ccx like `adopt`. Nothing else is ever signalled. One take over
per thread runs at a time. A request without a body is 400.

```json
{"ok": true, "killedPids": [84423],
 "thread": {"id": "thr_01…", "status": "idle", "activeSessionId": "a04413cf-…", "…": "…"}}
```
Errors: 404 unknown thread; **409** `conflict` when the session is not open elsewhere (it also clears a stale
`openElsewhere`) or a process refused to exit. The user loses the outside terminal's claude (its shell stays),
so confirm first.

### CLI

```
ccx thread takeover <thread> [--yes] [--json]   # asks on a TTY, showing pid/app/tty; --yes when not at a TTY
```

---

## 5. Zero-command install, self-contained binary, health

### Self-contained binary

`scripts/build-daemon-binary.sh [--out <path>] [--target bun-darwin-arm64|bun-darwin-x64]` →
**`dist/ccxd`** (~100 MB, `bun build --compile`). One file: daemon, CLI, MCP server (`ccxd mcp`), hook
scripts and JSON schemas embedded. Prints `{"version":"0.2.0","build":"<git describe>.<fingerprint>"}` and writes
`dist/ccxd.fingerprint`. **Build id (changed Dec 15):** `<git describe --always --dirty>.<first 12 hex digits of
scripts/daemon-fingerprint.sh>`, a hash over everything the binary embeds (daemon/packages sources, hook scripts,
schemas, lock/config files, bun version), so two builds from one dirty revision with different code report
different builds and the app's version/build comparison restarts the daemon. `apps/macos/scripts/bundle-daemon.sh`
uses the same fingerprint script. Bundle it as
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

Options: `--app-bundle-id <id>` (the app the LaunchAgent belongs to, written as `AssociatedBundleIdentifiers`;
default `$CCX_APP_BUNDLE_ID`, else the `CFBundleIdentifier` of the `.app` that contains the running `ccxd`, so the
app's bundled copy needs no flag; see §6), `--no-start` (files only), `--global-hooks` (also add ccx's hooks to Claude Code's user settings, so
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

More options: `--label <label>` and `--plist <path>` install under another launchd label / plist (isolated
instances, previews: never `dev.ccx.daemon`). Daemon settings found in setup's environment (`CCX_TAILSCALE`,
`CCX_TAILSCALE_LOGINS`, `CCX_TAILSCALE_BIN`, `CCX_TMUX_SOCKET`, `CCX_WORKTREE_ROOT`, `CCX_CLAUDE_BIN`,
`CCX_CODEX_BIN`, `CCX_CLAUDE_PROJECTS_DIR`) are written into the LaunchAgent; a variable that is not set keeps the value the
installed agent already has (an upgrade never drops `CCX_TAILSCALE=off`), an empty one removes it. Setup records
what it installed in `$CCX_HOME/install-manifest.json` and marks `$CCX_HOME` with `.ccx-home` (the daemon does
too).

### `ccx setup --uninstall [--json] [--label <label>] [--plist <path>] [--purge]` (new)

Removes only **this** installation: the launchd service is booted out only if `launchctl print` shows it runs
this `$CCX_HOME`'s daemon, the plist only if its `Label` and `CCX_HOME` match (else `ok: false`,
`launchAgent: "conflict"`, nothing changed). launchd drops a booted-out service asynchronously: uninstall waits
(≤5 s) until `launchctl print` confirms it is gone, so the first run succeeds. A bootout that fails, a service that
does not go away, or a `launchctl` that cannot tell whether the service exists (error, timeout) stops it before
anything is deleted (`launchAgent: "failed"`). Then the `ccx` link, the binary and the hook scripts setup recorded
in its manifest, and the daemon's generated terminal files (recognised by their header); directories only when
empty, so a user's own script in `~/.ccx/hooks` stays. A file that cannot be removed is reported in `notes` (its
step `failed`, `ok: false`) and the manifest is kept, so running uninstall again finishes. Hook scripts are kept
when the global hooks could not be removed (Claude Code's settings still run them). Keeps `~/.ccx` data
(database, token, logs) and never touches tmux or running claude sessions.

`--purge` also deletes ccx's data, only in a folder ccx can prove it owns (`.ccx-home` marker, or its database
and token; never `$HOME`, `/` or a top-level folder), and only files in the exact layout ccx writes: the database,
token, audit log, generated config, `logs/<name>.log`, `exports/<prj_id>/<thr_id>/<timestamp>.md`, and the
terminal-tab folder `shell/` (zsh state in ccx's ZDOTDIR), then the folder if empty. A symlinked `logs` or
`exports` is never followed. The `.ccx-home` marker is written only into a folder ccx created (or an empty one),
never into a folder that already held files. Anything else stays, and `data: "updated"` plus a note list it;
`data: "conflict"` when the folder is not provably ccx's; `data: "failed"` when a file could not be removed.
(Terminal tabs now keep zsh's history in the user's own `$HISTFILE` location, not in ccx's ZDOTDIR.)

```json
{"ok": true, "launchAgent": "removed", "executable": "removed", "cli": "removed", "hooksDir": "removed",
 "globalHooks": "unchanged", "notes": ["kept /Users/me/.ccx data (ccx.db, token, logs); tmux and running claude sessions are untouched"]}
```

### `GET /v1/health` (changed: new optional fields)

```json
{"ok": true, "version": "0.2.0", "pid": 4242, "startedAt": 1797269717015,
 "build": "8740614", "executable": "/Users/me/.ccx/bin/ccx",
 "capabilities": ["projects.update", "projects.delete", "thread.activity", "threads.terminal", "threads.takeover", "setup", "folderAccess"],
 "folderAccess": []}
```
Answered before recovery finishes (liveness). Needs the token (`~/.ccx/token`). **Upgrade rule for the app:**
if health fails, or `version`/`build` differ from `ccxd version --json` of the bundled binary, run
`ccxd setup --json`.

### Other CLI

```
ccx version --json     # {"version":"0.2.0","build":"8740614.3f9c2a1b7d0e"}   (plain `ccx version` unchanged)
ccx mcp                # the stdio MCP server (what mcp.json runs for the binary)
```

---

## 6. Folder access (macOS privacy folders)

Projects often live in `~/Desktop`, `~/Documents` or `~/Downloads` (or iCloud Drive, or an external volume).
macOS protects those folders (TCC, "Files and Folders"): the first time a process without a grant lists or stats
something inside, macOS shows **"“X” would like to access files in your Desktop folder"** and the system call
**blocks until the user answers**. A daemon that did that on its event loop froze completely (and the app with
it) while the prompt sat unanswered behind other windows.

### What the daemon does now

- **Never blocks on a prompt.** Whether a protected folder is accessible is found out by a *probe*: a child
  process (`/bin/ls <folder>`) that inherits the daemon's responsibility, so its prompt and its grant are the
  daemon's, but only the child waits. Start-up waits at most 2 s for the probes, then carries on.
- **Only registered folders.** A folder is probed only when it holds a registered project root or a thread's
  folder. Nothing else under a protected folder is touched (no realpath of an unmanaged session's cwd, no media
  file, no export) until that folder is known to be accessible.
- **Gated sync work.** Every synchronous fs call or `git` run on a project path checks the folder first
  (`access/folders.ts`, `folderGate()`): periodic work (lane scans, exports, transcript-dir prediction) silently
  skips a folder that is not `ok`; user actions (`POST /v1/projects`, `POST /v1/threads`, open, adopt, delete,
  git worktree operations) wait ≤1.5 s for the probe and otherwise answer **503 `unavailable`** with a message
  that says what to allow, e.g. `ccx is waiting for access to your Desktop folder: answer the macOS prompt …`.
- **One gate before every launch (Dec 15).** Every tmux window or pane ccx starts (new thread, workspace thread,
  fork, open, respawn, recovery placeholder, lane shell, take over) passes the same check first: a folder that
  is not accessible answers 503 before tmux is asked for anything. Recovery makes no placeholder in a folder that
  is not accessible yet: the thread keeps its folder and session, stays `dormant`, and starts when it is opened
  once access is granted.
- Folders that are not `ok` are probed again every 30 s (a denied probe returns at once and never prompts again),
  so turning access on in System Settings is picked up without a restart.
- Not macOS: nothing is protected, `folderAccess` is empty.

### `GET /v1/health` → `folderAccess` (new, optional) — `FolderAccess[]`

```json
"folderAccess": [
  {"path": "/Users/me/Desktop", "kind": "desktop", "status": "pending", "projects": 2},
  {"path": "/Users/me/Documents", "kind": "documents", "status": "ok", "projects": 1, "checkedAt": 1797269717015}
]
```
`kind`: `desktop` | `documents` | `downloads` | `icloud` | `volume`. `status` (`FolderAccessStatus`): `ok`;
`denied` (the user clicked Don't Allow, or turned it off: only System Settings › Privacy & Security › Files &
Folders can fix it, macOS will not ask again); `pending` (the prompt is up or the folder was not probed yet).
Only folders that hold a project are listed; an empty list means there is nothing to ask for.

### `POST /v1/folder-access` (new, no body) → `FolderAccessResponse` `{folderAccess: FolderAccess[]}`

Probes every listed folder that is not `ok` again and waits ≤1.5 s. Use it for the onboarding button: it is what
makes the macOS prompt appear (if it has not been answered yet); poll `GET /v1/health` (e.g. every 1 s while the
step is visible) for the answer.

### Which name the prompt shows (TCC attribution)

TCC asks on behalf of the *responsible process* (roughly: the app the user launched; children inherit it), and
stores the answer for that process's code identity.

| How the daemon runs | Responsible code | Prompt reads | Grant survives an update? |
|---|---|---|---|
| LaunchAgent `dev.ccx.daemon` running `~/.ccx/bin/ccx daemon` (what `ccx setup` installs), no association | the agent's own binary (a launchd agent has no parent app) | **"ccx" would like to access…** (the executable name, no usage text) | **No** while `ccxd` is ad-hoc signed (`bun build --compile`): the identity is its cdhash, so every new binary is a new client and the user is asked again |
| Same, run from source (`bun …/main.ts` via the wrapper) | the `bun` binary | **"bun" would like…** | as long as bun's signature stays the same. Note: from source the daemon *code* is read from the repo, so a repo on the Desktop needs this grant before the daemon can even start |
| LaunchAgent with `AssociatedBundleIdentifiers = [dev.ccx.mac]` (now written by `ccx setup` when it runs from the app's bundled `ccxd`) | the app `dev.ccx.mac`, **if** the agent binary is signed by the same Team ID as the app | **"ccx" would like… + the app's `NSDesktopFolderUsageDescription`**, listed under the app in System Settings | yes (keyed to the app's designated requirement) |
| Child process of the running app (the app spawns `ccxd daemon` itself) | the app | the app's name and usage text | yes, but the daemon then depends on the app (no KeepAlive across app quits / reboots) |
| `SMAppService.agent(plistName:)` with the plist in `ccx.app/Contents/Library/LaunchAgents` and `BundleProgram` pointing at the bundled `ccxd` | the app (SMAppService records the association itself) | the app's name and usage text | yes |
| `ccx daemon` started from Terminal/Warp/iTerm | that terminal app | "Terminal" / "Warp" … | n/a (dev only) |

claude itself runs inside the ccx tmux server, which the daemon started, so claude inherits the daemon's
responsibility: one grant to the daemon covers claude working in that folder too. (If the ccx tmux server was
first started from a terminal app, e.g. `ccx attach` before the daemon ran, the terminal app is responsible.)

Apple's documentation for the launchd key: "If you ship a launchd agent that's not installed using SMAppService,
make macOS aware of the responsible code by setting the AssociatedBundleIdentifiers property". Apple DTS
confirms it is generally sufficient but has seen privacy kinds where the prompt still names the agent (local
network on macOS 15.2–15.3); TCC's tracing is undocumented and changes between releases. **Not yet verified on a
device for the Desktop/Documents prompt** (that needs a signed build; testing it here would have shown a real
prompt on the developer's machine).

**Chosen:** daemon side, `ccx setup` writes `AssociatedBundleIdentifiers` (auto-detected from the enclosing
`.app`), plus the never-block behaviour and `folderAccess` above, which help whatever name the prompt shows. The
next step, if the device test shows "ccx" without the app's usage text or re-prompts after an update, is
SMAppService (below).

### The helper app (`Undercut Helper.app`)

What replaced that plan for a build without a Developer ID. Two things made macOS ask again and again:

- The daemon's identity is its hash, so each update is a new client.
- The tmux server outlives the daemon that started it. When that daemon is gone, every process in the server becomes
  responsible for itself, and each program is asked about separately (checked with
  `responsibility_get_pid_responsible_for_pid`).

So `ccx setup` installs a small app, `$CCX_HOME/helper/Undercut Helper.app` (`apps/macos/Helper/main.c`), and leaves it
alone afterwards: only a raised `HELPER_VERSION` replaces it, and then the user has to allow it again. launchd runs
`ccx-helper run ~/.ccx/bin/ccx daemon`, and the daemon starts the tmux server through `ccx-helper hold tmux …`, a
helper process that is responsible for itself and lives as long as the server. Both are the same app to macOS.
Isolated instances (another label) have no helper unless `CCX_SETUP_HELPER=1`; build one with its own
`CCX_HELPER_ID` for that.

`GET /v1/health` has `fullDiskAccess: {status: "granted" | "denied", sessions, helper}`; `sessions` is false while the
tmux server is still one started without the helper.

### macOS app TODO

1. **Sign `ccxd` with the app's Developer ID** (same Team ID, hardened runtime, a stable identifier such as
   `codesign -s "$IDENTITY" -o runtime -i dev.ccx.daemon --timestamp …/Resources/daemon/ccxd`) in
   `apps/macos/scripts/bundle-daemon.sh` or a build phase *before* the app is signed. Without it the association
   is ignored and the grant is lost on every daemon update (ad-hoc cdhash identity). `ccx setup` copies the
   signed file byte-for-byte to `~/.ccx/bin/ccx`, so the copy keeps the signature.
2. **Usage strings** in the app's Info.plist (`INFOPLIST_KEY_…` in `project.yml`):
   `NSDesktopFolderUsageDescription`, `NSDocumentsFolderUsageDescription`, `NSDownloadsFolderUsageDescription`
   ("ccx runs Claude Code in your projects. Projects in this folder need access to it."), and
   `NSFileProviderDomainUsageDescription` / `NSRemovableVolumesUsageDescription` /
   `NSNetworkVolumesUsageDescription` for iCloud Drive and other volumes.
3. **Onboarding step** "Allow ccx to access your Desktop folder" when health has `capabilities` ∋ `folderAccess`
   and any `folderAccess[].status != "ok"`:
   - `pending`: button **Allow access…** → `POST /v1/folder-access` (the macOS prompt appears; tell the user to
     click Allow), then poll `GET /v1/health` every second until `ok`.
   - `denied`: explain and open System Settings at Files & Folders:
     `x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders`; keep polling.
   - Also show it inline when an action fails with 503 `unavailable` whose project is inside a listed folder.
4. **Isolated instances** (`run-isolated.sh`, previews): run `ccxd setup` and `ccxd setup --uninstall` with
   `--label <the instance's own label> --plist <its plist>` (and its own `CCX_HOME`). Without them uninstall now
   refuses (`launchAgent: "conflict"`) instead of booting out the user's real `dev.ccx.daemon`.
5. **"Delete data" on uninstall**: call `ccxd setup --uninstall --purge --json` instead of deleting `CCX_HOME`
   recursively; show `notes` when `data` is `updated` (files ccx did not create were left) or `conflict`.
6. **Optional, if the device test is not satisfactory:** register the daemon with
   `SMAppService.agent(plistName: "dev.ccx.daemon.plist")` instead of `ccx setup`'s LaunchAgent. The plist then
   lives in `ccx.app/Contents/Library/LaunchAgents/`, uses `BundleProgram`
   (`Contents/Resources/daemon/ccxd`) + `ProgramArguments` `[ccxd, daemon]`, and can only carry static
   `EnvironmentVariables` (the daemon would need to compute PATH itself; `ccx setup --no-start` can still do the
   binary/hook/CLI steps). The user approves it once in Login Items. Keep the label `dev.ccx.daemon` so the
   switch-over boots out the old agent.

---

## 7. Moving threads in the tree (un-nest / re-nest)

Forks are still nested under the thread they were forked from automatically (app/MCP fork, `/fork` and
`/branch` in the TUI). The user can now move a thread:

### `PATCH /v1/threads/:id` — `UpdateThreadRequest.parentThreadId` (new, `string | null`)

- `null`: move to the **top level**. Sets `Thread.userDetached: true`, so fork auto-detection (transcript lineage,
  fork-point resolution, recovery) never nests it again.
- a thread id: nest under that thread. It must be in the same project, not the thread itself and not one of its
  descendants (else **400 `bad_request`**). Clears `userDetached`.
- `kind` stays `fork` and the fork point is kept. A no-op answers 400 "nothing to update" like any empty
  update. Publishes `thread.updated`.

### `Thread` (new optional fields)

- `forkedFromThreadId`: forks only, the thread it was forked from. Unlike `parentThreadId` it never changes when
  the fork is moved (cleared only when that thread is deleted). Show a small "forked from X" hint for a fork
  whose `parentThreadId` differs from it (e.g. at the top level).
- `userDetached`: true after a manual move to the top level.
- `forkedFromSessionId` (**new, Dec 15**): forks only, the session the fork was made from, recorded at fork time
  and never changed (not by a move, not when the source thread is deleted; store migration v9 fills it for
  existing forks). Re-running a fork whose own transcript never appeared (open, prompt, recovery) uses it, never
  the thread the fork is nested under now; with no known source the open answers 409 instead.

Existing forks get `forkedFromThreadId = parentThreadId` (store migration v6).

### CLI

```
ccx thread move <thread> --top-level
ccx thread move <thread> --under <parent>
```

---

## QA round (Dec 15): pairing, ownership, terminal size, honest deletes, history, states, recovery, titles, prerequisites

From the product QA review of Dec 15 (`ccx-QA-2026-12-15/REVIEW.md`). New capabilities in `GET /v1/health`:

| Capability | What it enables |
|---|---|
| `pairing` | §Q1: `POST /v1/pairing`, claim/poll, approve/deny, `GET/DELETE /v1/devices`, `HealthResponse.fingerprint` |
| `adopt.check` | §Q2: `GET /v1/threads/:id/adopt`, `AdoptRequest.confirm`, single-writer checks |
| `settings.outsideSessions` | §Q2b: `GET/PUT /v1/settings/outside-sessions` |
| `pty.roles` | §Q3: `?role=` on the PTY, `role` frames, `GET/POST /v1/threads/:id/size-control` |
| `delete.preview` | §Q4: `GET /v1/threads/:id/delete-preview`, `GET /v1/projects/:id/delete-preview`, richer delete responses |
| `history` | §Q5: `GET /v1/threads/:id/history`, `GET/POST /v1/threads/:id/scroll` |
| `thread.exitState` | §Q6: `Thread.lastExit`, `Thread.resumable`, `Thread.canFork`, `Session.hasMessages` |
| `titles.auto` | §Q8: `Thread.titleSource`, automatic titles |
| `titles.sessionSync` | §Q8b: a thread's title and its Claude session's name follow each other (setting `syncSessionTitle`) |
| `prerequisites` | §Q9: `HealthResponse.prerequisites` / `ready`, `POST /v1/prerequisites`, `ccx setup --json` fields |
| `recovery.live` | §Q7: `recovery` event, `StateSnapshot.recovery`, tmux watchdog, start-up discovery of outside sessions |

### Q1. Pairing without commands (P0 #1)

`ccx token` now prints **the token itself** (what the old iPhone screen asked for); `ccx token --path` prints the
file's path (`--show` is kept as an alias of the default). The intended path needs no command at all:

```
Mac app "Pair iPhone"                      iPhone "Scan code"
POST /v1/pairing ───────────────► QR code (PairingOffer.qr) + the code typed as fallback
                                  POST /v1/pairing/claim {code, deviceName}   (no Authorization)
pairing.requested event ◄──────── 202 {claimId, pollToken, fingerprint, …}
"Pair “Alex's iPhone”?" Allow     POST /v1/pairing/claim/poll {pollToken}  (~1/s) → {status:"pending"}
POST /v1/pairing/:id/approve ───► next poll → {status:"approved", token:"ccxd_…", deviceId}  (once)
```

The device stores `token` in its Keychain and sends `Authorization: Bearer <token>` on every route (HTTP, events,
PTY), on the Tailscale listener like before. The Mac's own token (`$CCX_HOME/token`) keeps working unchanged.

#### `POST /v1/pairing` (loopback, the Mac's own token) → `PairingOffer`

Opens **the** pairing window (one at a time: a new offer replaces the previous code). The code is single use, valid
5 minutes, and the window closes after 5 wrong codes.

```json
{
  "pairingId": "pai_9f2c…", "code": "K7Q2-M9XD", "expiresAt": 1797270300000,
  "payload": {"v": 1, "hosts": ["mac.tail-1234.ts.net", "100.64.0.7"], "port": 47800, "code": "K7Q2-M9XD",
              "fingerprint": "3fa1-09bc-77de-1204", "name": "Studio", "expiresAt": 1797270300000},
  "qr": "ccx-pair:v1:eyJ2IjoxLCJob3N0cyI6…",
  "reachability": {
    "ok": true,
    "tailscale": {"enabled": true, "installed": true, "running": true, "dnsName": "mac.tail-1234.ts.net",
                  "ips": ["100.64.0.7"], "listening": true},
    "listening": ["127.0.0.1", "100.64.0.7"],
    "hosts": [{"host": "mac.tail-1234.ts.net", "kind": "magicdns", "listening": true},
              {"host": "100.64.0.7", "kind": "tailscale", "listening": true},
              {"host": "192.168.1.20", "kind": "lan", "listening": false},
              {"host": "127.0.0.1", "kind": "loopback", "listening": true}],
    "problems": []
  }
}
```

- Render `qr` as the QR code (`ccx-pair:v1:` + base64url of `payload` JSON; not a URL scheme: only the app's scanner
  reads it). Show `code` under it for typing by hand.
- `payload.hosts`: what the phone tries, in order, on `payload.port`: the MagicDNS name, then the Tailscale IPs, only
  addresses the daemon really listens on. LAN addresses are **not** in it: the daemon never listens on the LAN
  (SPEC §0.9); they appear in `reachability.hosts` with `listening: false` so the app can say why.
- `reachability.ok` false → show `problems[].message` before (or instead of) the QR code. `problems[].code`:
  `tailscale_disabled` (daemon runs with `CCX_TAILSCALE=off`), `tailscale_missing` (no Tailscale CLI on the Mac),
  `tailscale_stopped` (not connected), `tailscale_not_listening` (connected, the daemon binds it within 30 s).
- `fingerprint` (`HealthResponse.fingerprint` too): identity of this daemon, derived from its token. The claim and poll
  answers carry it; the phone compares it with the QR code's to be sure it reached the Mac it scanned.

`DELETE /v1/pairing` closes the window (dialog dismissed). Claims already made stay answerable.

#### `POST /v1/pairing/claim` (no Authorization) — `PairingClaimRequest` `{code, deviceName}`

Answered on the Tailscale listener (behind the usual Host/Origin guards and the Tailscale whois check). Rate-limited
per address (20 attempts per 10 minutes, right or wrong); the code is compared in constant time, ignoring case,
dashes and spaces (`O`→`0`, `I`/`L`→`1`). A claim from this Mac itself (loopback or its own Tailscale address) is
**403** unless the daemon runs with `CCX_PAIRING_ALLOW_LOOPBACK=1` (simulator, tests; it is still marked
`peer.local: true` and needs approval).

`202` → `PairingClaimResponse` `{claimId, pollToken, status: "pending", expiresAt, fingerprint, name?}`.
Errors: 400 bad body, 403 wrong code / from this Mac, 404 no window open (the Mac must open a new one), 429.

#### `POST /v1/pairing/claim/poll` (no Authorization) — `PairingPollRequest` `{pollToken}` → `PairingPollResponse`

`{status, expiresAt, fingerprint}` plus, the first time it is `approved`, `token` and `deviceId` (the claim is then
gone: a later poll is 404). `denied` / `expired` end it too. Unknown `pollToken` → 404 (counted for the rate limit).
An approved token that is never fetched before the claim expires is removed again (`device.revoked`).

#### Mac side (loopback, the Mac's own token; a device token gets **403**, the Tailscale listener **404**)

| Route | Answer |
|---|---|
| `GET /v1/pairing/pending` | `PairingPendingResponse` `{claims: PairingClaim[]}` (pending only, oldest first) |
| `POST /v1/pairing/:id/approve` | `PairingDecisionResponse` `{claim, device}`; 404 unknown/expired, 409 already answered |
| `POST /v1/pairing/:id/deny` | `PairingDecisionResponse` `{claim}` |
| `GET /v1/devices` | `ListDevicesResponse` `{devices: Device[]}` |
| `DELETE /v1/devices/:id` | `{ok: true}`; its token stops working at once, its event streams and terminals close with **4401** |

`PairingClaim` (`device.schema.json#/$defs/PairingClaim`): `{id, deviceName, status, createdAt, expiresAt, peer:
{address, local, login?, node?}, deviceId?}`. `peer.login` / `peer.node` come from `tailscale whois` (show "from
node *iphone*, me@example.com"); `peer.local: true` means the request came from this Mac: warn.
`Device` (`device.schema.json`): `{id, name, createdAt, lastSeenAt?, login?, node?}`. Tokens are `ccxd_<id>.<secret>`
and only their SHA-256 is stored (store migration v10, table `devices`).

#### Events

| Event | Payload | Client |
|---|---|---|
| `pairing.requested` | `{claim}` | Mac: show the confirmation ("Pair “Alex's iPhone”? Allow / Don't Allow") |
| `pairing.resolved` | `{claim, device?}` (`claim.status` approved / denied / expired) | dismiss it; refresh devices |
| `device.revoked` | `{deviceId}` | drop it from the devices list |

### Q2. Move into ccx never starts a second writer (P0 #2)

Before a session started outside ccx is moved into a ccx window, every claude CLI process whose current folder is
the session's folder (symlinks resolved; also `node …/cli.js` and script wrappers named `claude`) is classified by
the conversation it writes:

| Evidence | Example | Verdict |
|---|---|---|
| its hooks reported the session for that pid (ccx-launched claude, or the global hooks of Q2b) | any | `same_session` / `other_session` |
| its arguments name it | `claude --resume <id>`, `-r <id>`, `--session-id <id>` | `same_session` / `other_session` |
| nothing proves it | `claude`, `claude -c`, `claude --continue`, `claude -r` (picker), a fork without `--session-id` | `unknown_session` |

- `same_session` → **409** always (also with `force`): "this conversation is still open (pid 84423, `claude -c` in
  Warp ttys003): take it over, or quit it there (/exit) first". Use Take over (§4) for that.
- `unknown_session` → **409** with the pids and commands, unless the user confirmed those exact processes as a
  different conversation (`confirm`) or the legacy `?force=true` is given.
- `other_session` → fine.
- The transcript must have been quiet for 8 s (unchanged). Everything is checked **again immediately before tmux
  starts claude**; if the writers changed in between, nothing is started, the thread goes back to how it was (an
  outside session, `thread.updated`), and the answer is 409 ("… changed since you confirmed …").
- **Could not check is not "no writers"** (QA 2026-12-15 P0): when the process list cannot be read, or the folder
  of a live claude process cannot be read (lsof failed, timed out or left it out), the answer is **409
  `writers_unknown`** ("ccx could not check which claude processes run in … so nothing was started …"), also with
  `force` or `confirm`, at the preflight, the POST and the final check right before the launch. The same rule holds
  for take over (nothing is ended or resumed), for opening or prompting a stopped thread right after a failed
  open-elsewhere scan (409 `writers_unknown`, nothing starts), and a failed scan never clears `openElsewhere`.

#### `GET /v1/threads/:id/adopt` (new) → `AdoptCheckResponse`

What a move would do now; changes nothing. Use it for the confirmation sheet.

```json
{"ok": false, "needsConfirmation": true, "sessionId": "2f1c…", "cwd": "/Users/me/src/shop", "quietForMs": 42000,
 "reason": "claude is running in /Users/me/src/shop (pid 84423, `claude -c` in Warp ttys003) and ccx cannot tell which conversation it writes. Quit it there (/exit), then move; if it is a different conversation, confirm that in the app",
 "writers": [{"pid": 84423, "started": "Tue Dec 15 01:23:45 2026", "evidence": "none", "command": "claude -c",
              "tty": "ttys003", "app": "Warp", "verdict": "unknown_session"}]}
```

`writersUnknown: true` (new): the check itself failed; `ok` and `needsConfirmation` are false, `writers` is empty and
`reason` says why. Show the reason with **Check Again** (GET again); never offer Move or a confirmation then.

`needsConfirmation` is true only when every blocker is `unknown_session` (and the transcript is quiet): ask "Is the
claude in Warp (ttys003) working on a different conversation?" With a `same_session` writer offer Take over instead.
A writer without `started` cannot be confirmed (quit it there).

#### `POST /v1/threads/:id/adopt` (changed) — optional body `AdoptRequest`

```json
{"confirm": [{"pid": 84423, "started": "Tue Dec 15 01:23:45 2026"}]}
```
`confirm`: the `unknown_session` writers exactly as `AdoptCheckResponse.writers` showed them (pid + start time). Any
other unknown writer (new process, pid reused, restarted) → 409 again: show the fresh check and ask again. No body
behaves as before minus the second-writer risk. `?force=true` still skips the unknown writers (CLI `ccx thread adopt
--force`), never a `same_session` one.

#### Q2b. Outside-session integration (`GET/PUT /v1/settings/outside-sessions`, new)

The existing global-hooks opt-in (`ccx setup --global-hooks`) as a setting the app can offer with consent: ccx's hooks
in Claude Code's user settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR`), so sessions started in any
terminal show up in ccx and report the session each pid writes. With it, a `claude -c` in Warp becomes
`other_session`/`same_session` instead of `unknown_session`, so Move into ccx rarely needs a confirmation.

`GET` → `OutsideSessionsSettings`:
```json
{"enabled": false, "partial": false, "settingsPath": "/Users/me/.claude/settings.json",
 "changes": [{"path": "/Users/me/.claude/settings.json", "action": "add", "description": "hook SessionStart (timeout 5)"},
             {"path": "/Users/me/.claude/settings.json", "action": "add", "description": "statusLine wrapped by ccx-statusline"},
             {"path": "/Users/me/.claude/CLAUDE.md", "action": "add", "description": "CLAUDE.md rename_thread line (Q14)"}]}
```
`changes` = what flipping the switch would do (turning on when off, off when on): show it in the consent sheet.
`PUT {"enabled": true|false}` (loopback, the Mac's own token; a device token or the Tailscale listener → 403) applies
it and answers the same shape with the changes made and `backupPath` (copy of the settings file before the first
write). Additive and reversible: the user's own hooks and settings stay; turning it off removes only ccx's entries.
Never changed implicitly.

### Q3. A phone never shrinks the Mac's terminal (P1 #4)

Every terminal connection (`WS /v1/threads/:id/pty`, `WS /v1/lanes/:id/pty`) has a **role** (`PtyRole`):

| Role | tmux | Default for |
|---|---|---|
| `primary` | normal client: the window follows its size | loopback with the Mac's token (desktop) |
| `viewer` | attached with `-f ignore-size`: it never resizes the window, also not when it types or resizes | the Tailscale listener or a device token (phone) |

Ask explicitly with `?role=primary|viewer` on the upgrade (400 for anything else). A viewer gets the window at the
primary's size: render it at that size and let the user pan or zoom (the `ready` frame's role tells which). When only
viewers are attached nothing resizes the window. Several primaries: the one used last wins (tmux `window-size latest`).

`PtyServerMessage` (changed): `ready` and `selected` now carry `clientId` (`pty-…`, this connection) and `role`; a new
text frame `{"type": "role", "role": "primary"|"viewer", "clientId": "pty-…", "threadId": "thr_…"}` arrives when
size control moves.

#### `GET /v1/threads/:id/size-control` (new) → `SizeControlResponse`

```json
{"threadId": "thr_01…",
 "controller": {"clientId": "pty-3f2a9c01b2c4", "role": "primary", "cols": 119, "rows": 35, "remote": false},
 "clients": [{"clientId": "pty-3f2a9c01b2c4", "role": "primary", "cols": 119, "rows": 35, "remote": false},
             {"clientId": "pty-77ab01c2d3e4", "role": "viewer", "cols": 45, "rows": 20, "remote": true,
              "deviceId": "dev_01…"}]}
```
The terminals showing this thread right now (`remote`: over Tailscale; `deviceId` when it used a device token) and
who sets the size (`controller`, absent when only viewers watch). Show "Size: this Mac" / "Size: Alex's iPhone".

#### `POST /v1/threads/:id/size-control` (new) — `SizeControlRequest` `{"clientId": "pty-…"}` → `SizeControlResponse`

Hands size control to that terminal (it must be showing this thread, else 404): it becomes `primary`, every other
primary terminal showing the thread becomes a `viewer` (each changed connection gets a `role` frame), and the window
takes the new controller's size at once. Take it back the same way from the Mac (its own `clientId` from `ready`).
Roles belong to the connection: a terminal that switches tabs (`select`) keeps its role.

### Q4. Honest delete previews (P1 #5)

Ask before you delete, and say exactly what will happen. Both previews run the same planning code as the delete
itself (git checks included) and change nothing.

#### `GET /v1/threads/:id/delete-preview[?force=true]` (new) → `ThreadDeletePreview`

Exactly what `DELETE /v1/threads/:id` with the same `force` would do now. **Superseded in part by §8 "Delete: explicit choices"** (choices,
`owned` / `defaultChecked` / `dirtyFiles` / `aheadBy`, no 409 for unmerged branches).

```json
{"threadId": "thr_01…", "title": "Terminal", "kind": "terminal", "closesTab": true,
 "processes": [{"pid": 4242, "what": "shell", "command": "zsh"}],
 "worktree": {"path": "/Users/me/src/shop", "action": "keep", "reason": "main_repo"},
 "branch": {"name": "main", "action": "keep", "reason": "not_owned"},
 "mainRepoTouched": false, "conversationKept": false, "requiresForce": false, "childrenMovedToTopLevel": []}
```

| Field | Meaning |
|---|---|
| `processes` | what runs in the tab and is stopped: `claude` (an in-progress conversation is interrupted), the tab's `shell`, or another `program` (e.g. `npm run dev`). Empty: nothing runs (a tab not reopened since a restart, an exited claude). Say "Quit Claude" only when a `claude` entry is there |
| `worktree` | the thread's folder: `remove`, or `keep` with `reason`: `main_repo` (the project folder), `not_owned` (ccx did not create it: an outside session's folder or a user's checkout), `shared` (+ `sharedWith`), `changed` (no longer the checkout ccx made), `dirty`, `unmerged`. Absent: no folder of its own (workspace threads) |
| `branch` | `delete` or `keep` with `reason`: `not_owned` (e.g. `main`), `shared`, `unmerged`, `worktree_kept` |
| `mainRepoTouched` | always `false`: the project folder, its files and its branch are never touched |
| `conversationKept` | it had a Claude conversation; the transcript stays in Claude Code's history |
| `requiresForce` / `blocked` | without `force` the delete answers 409 and nothing changes; `blocked` says what force would discard ("worktree … has uncommitted changes", "branch … is not merged"). Ask again with `?force=true` to show the forced outcome |
| `childrenMovedToTopLevel` | forks nested under it: they stay, at the top level |
| `newWorktreeOwner` | a fork sharing the worktree that takes it over |

Suggested wording: Close Tab (window only) is not a delete; **End Shell** / **Delete Thread** use this preview;
never make the destructive button the default Return key.

#### `GET /v1/projects/:id/delete-preview` (new) → `ProjectDeletePreview`

Exactly what `DELETE /v1/projects/:id?force=true` would do: `threads` (each a `ThreadDeletePreview`, in deletion
order, where dirty / unmerged work is **kept** instead of refusing), plus totals `removedPaths`, `keptPaths` (thread
folders that stay on disk, not counting the project folder), `deletedBranches`, `lanes` (workspace lane shells that
close; their worktrees stay), `mainRepoTouched: false`, `requiresForce` (it has threads).

#### Deleted conversations stay deleted (QA 2026-12-15 P1)

Deleting a thread records each of its session ids as dismissed (store v17, durable, independent of the transcripts,
which Claude Code keeps). Outside-session discovery (transcripts read at start-up or later, and hook events of
sessions ccx does not know) skips a dismissed session unless it shows **new activity after the delete**: a
transcript written later than 5 s after it, or a hook event other than SessionEnd (someone resumed it in another
terminal). Then it is listed again as an outside session and the dismissal is lifted.

Delete previews count an outside session (`unmanaged`) in the same folder as a user of the folder (`shared`) only
while a claude runs it (`openElsewhere`); a dormant transcript does not keep a folder.

#### Delete responses (changed, additive)

- `DeleteThreadResponse` gains `worktree` (`DeleteWorktreePlan`: what happened to the folder, with the reason it was
  kept), `branch` (`DeleteBranchPlan`) and `stopped` (`DeleteProcess[]`, what was running). `keptWorktree` is still
  set for kept ccx worktrees (dirty / unmerged / changed).
- `DeleteProjectResponse` gains `repoPath` (never touched) and `keptPaths`: every thread folder still on disk after the
  delete. Show a receipt ("Kept: ~/src/.ccx-worktrees/shop/fix-cart-ab12cd · Reveal in Finder").

### Q5. Find in terminal history (P1 #7)

tmux keeps up to 50 000 rows of scrollback per thread. The app can search all of it and scroll the terminal to a
match, without the user knowing tmux.

#### `GET /v1/threads/:id/history?q=…[&regex=true][&case=true][&limit=200][&context=2]` (new) → `HistorySearchResponse`

`q` (1–500 characters) is found case-insensitively as plain text; `regex=true` makes it a JavaScript regular
expression (400 when invalid, or when it repeats a repeated group such as `(a+)+` / `(a|aa)*`, which could take too
long); `case=true` makes it case-sensitive. Wrapped lines are searched joined. The newest `limit` matches (max 1000)
come back oldest first; `truncated` says older ones were left out (or the 1.5 s budget ran out).

```json
{"threadId": "thr_01…", "query": "npm ERR", "regex": false, "lines": 18342, "truncated": false,
 "matches": [{"line": 17120, "text": "npm ERR! code ELIFECYCLE", "ranges": [{"start": 0, "end": 7}],
              "before": ["> app@1.0.0 build", "> tsc -p ."], "after": ["npm ERR! errno 2"]}],
 "position": {"threadId": "thr_01…", "live": true, "offset": 0, "historySize": 18310, "paneHeight": 35, "topLine": 18310}}
```
`line`: the screen row the matching line starts on (0 = oldest row kept), what `POST …/scroll` takes. `ranges` are
UTF-16 offsets into `text` (highlight them). Errors: 400 (`q` missing, bad flags/limit, bad pattern), 404 unknown
thread, 409 the tab's terminal is not open (or an outside session).

#### `POST /v1/threads/:id/scroll` (new) — `ScrollRequest` → `ScrollPosition`

Exactly one of:
- `{"line": 17120}`: scroll so that row is near the middle of the view (tmux copy mode),
- `{"to": "pageUp"}` / `{"to": "pageDown"}` (leaving copy mode at the bottom) / `{"to": "top"}`,
- `{"to": "live"}`: **Jump to Live** (leave copy mode).

#### `GET /v1/threads/:id/scroll` (new) → `ScrollPosition`

`{threadId, live, offset, historySize, paneHeight, topLine}`: `live` false while scrolled back (show "Jump to Live");
`offset` rows above live; position indicator = `topLine / (historySize + paneHeight)`. Poll it while the find bar is
open, or after scrolling. Copy mode belongs to the pane: when the user scrolls one client (or with the mouse wheel in
the terminal), every client showing that thread scrolls with it; typing into the terminal while scrolled back goes to
tmux's copy mode, so jump to live before sending input.

### Q6. Shell vs Claude: what ended and what can be recovered (P1 #8)

#### `Thread` (new optional fields, always set by current daemons except `lastExit`)

| Field | Meaning |
|---|---|
| `lastExit` (`LastExit`) | `{what: "shell"|"claude", code?, reason?, at}`: what ended last. `shell`: a terminal tab's shell ended (Ctrl-D, `exit`, its pane died). `claude`: claude ended (SessionEnd: `reason` from Claude Code, e.g. `prompt_input_exit`; or a claude tab's pane died: `code`). Cleared when it starts again (a claude starting in a terminal tab clears a `claude` exit; reopening a tab clears both). Absent: nothing ended since it last started |
| `resumable` | there is a conversation **with messages** to continue (the active session's transcript exists). `false`: no session yet, or claude quit / failed before the first message |
| `canFork` | forking is possible (same evidence: a conversation with messages) |

`Session.hasMessages` (new): its transcript has a user or assistant message. Set from the transcript tailer (first
message), at SessionStart for a resumed session or one whose transcript file already exists, and on daemon start for
existing rows (store migration v11 adds `threads.last_exit`, `sessions.has_messages`).

Suggested banner logic for an ended tab:

| State | Action |
|---|---|
| `lastExit.what == "shell"` | "Shell exited (code 0)" · **Restart Shell** (`POST …/open`) |
| `lastExit.what == "claude"` and `resumable` | "Claude ended" · **Resume Conversation** (`POST …/open`, or `claude --resume` in a terminal tab) |
| `lastExit.what == "claude"` and not `resumable` | "Claude stopped before the conversation started" · **Retry Claude** |

Hide Fork unless `canFork`.

#### `POST /v1/threads/:id/fork` (changed errors)

Without a conversation the answer is **409** with a sentence to show as is (no ids):
- no session: "Nothing to fork yet: Claude has not started a conversation in this thread." (terminal tabs: "…start
  Claude in this terminal (type `claude`) and send a first message.")
- a session without messages: "Nothing to fork yet: this conversation has no messages. Send Claude a message first."

### Q7. Recovery while running (P1 #11)

- **Outside sessions on start-up.** A session started in another terminal while the daemon was down (its transcript
  written in the 30 minutes before the daemon started, not claimed by a thread) is listed right after start-up, not
  only after its next message.
- **tmux lost while the daemon runs.** The daemon asks ccx's tmux server for its pid every second. When no server
  answers, or another one does (something started a fresh server in between), every window was lost: the daemon
  runs the start-up reconciliation again at once (a lazy window per thread), starts **pinned threads and the ones
  that were in the middle of a turn** (`working` / `needs_input`) one at a time (never a session that is open in
  another terminal), marks their in-flight subagents and background shells interrupted, and publishes `recovery`.
  Detection plus rebuild takes about 1–2 s.

#### Event `recovery` (new) and `StateSnapshot.recovery` (new, optional) — `RecoveryInfo`

```json
{"type": "recovery", "seq": 1204, "ts": 1797271000000, "payload": {"recovery": {
  "reason": "tmux_lost", "at": 1797271000000, "windowsRecreated": 5, "agentsInterrupted": 1,
  "stopped": [{"threadId": "thr_01…a", "title": "fix cart", "processes": ["claude"], "wasWorking": true},
              {"threadId": "thr_01…b", "title": "zsh — shop", "processes": ["shell", "claude"]},
              {"threadId": "thr_01…c", "title": "npm run dev", "processes": ["shell"]}],
  "resumable": [{"threadId": "thr_01…a", "title": "fix cart", "sessionId": "2f1c…", "resumed": true},
                {"threadId": "thr_01…b", "title": "zsh — shop", "sessionId": "77aa…", "resumed": false}]}}}
```
- `reason`: `tmux_lost` (while running) or `startup` (windows were missing when the daemon started: reboot, tmux
  killed while it was down; only reported when something was rebuilt).
- `stopped`: what was running in each tab and is gone (`claude`: a conversation process, `wasWorking`: mid-turn;
  `shell`: the tab's shell and whatever ran in it, e.g. a dev server). Say it plainly: these processes did not
  survive; "nothing is lost" applies to the conversations and the organisation, not to in-flight shell work.
- `resumable`: conversations that continue: `resumed: true` is **verified** running again (QA 2026-12-15 P1: a live
  claude with that session id came up in the tab: its SessionStart hook reported it, or a claude whose arguments name
  the session stayed up for 1.5 s; checked for up to 12 s); `false` = **ready to resume** (it resumes when its tab is
  opened, or with Resume Conversation). `attempted: true` (new): ccx started it but it did not come back (e.g. the
  resumed claude ended at once and the terminal is at its shell prompt): show it under "Ready to resume", never as
  "Already running again". Because of the check, the `recovery` event comes a few seconds after the rebuild (up to
  ~12 s when a resume fails); at start-up it is published once the daemon serves again.
- `StateSnapshot.recovery` carries the last one of this daemon run, so a client that connects later can still show
  it once (compare `at` with what it showed).

### Q8. Readable titles (P2)

`Thread.titleSource` (new, optional): `default` | `prompt` | `job` | `user` (absent from older daemons: treat as
`user`). Until the user renames a thread, the daemon titles it:

| Thread | Title |
|---|---|
| new, no title, or a placeholder title (`New thread`, `Terminal`, `New terminal`, `New Claude thread`, `Terminal session …`, numbered forms) | the placeholder, numbered when the project already has it (`Terminal`, `Terminal 2`, …), `default` |
| Claude thread, first real prompt (UserPromptSubmit, or `prompt` on create) | one short line from it (markdown dropped, cut at ~48 characters with `…`; slash commands ignored), `prompt`, set once |
| terminal tab | what runs in it, refreshed every ~3 s: the foreground job (`npm run dev`, `vim notes.md`) or at the prompt the shell and folder (`zsh — shop`, `~` for home), `job`; while claude runs in it, its first prompt's title (`prompt`) stays |
| any `PATCH {title}` (the user, or Claude's `rename_thread`) | `user`: never changed automatically again |

Automatic titles are unique within a project (a ` 2`, ` 3`… suffix); a user's title is never touched. Existing threads
(store migration v12): the placeholders above become `default`, every other title is the user's. Clients: send no
title (or keep sending "Terminal") for new tabs; titles arrive with `thread.updated`.

### Q8b. Thread title ⇄ Claude session name

Claude Code names a session with `/rename <name>` or `claude --name <name>`; that name is what `claude --resume`
lists. It is stored in the session transcript as two lines (verified on 2.1.347, exact shape and key order):

```jsonl
{"type":"custom-title","customTitle":"fix cart","sessionId":"2f1c…"}
{"type":"agent-name","agentName":"fix cart","sessionId":"2f1c…"}
```

With the daemon setting `syncSessionTitle` on (the default; environment `CCX_SYNC_SESSION_TITLE=0`/`false`/`off`/`no`
in the daemon's environment turns it off) the two stay in step. No API shape changed; clients keep sending
`PATCH /v1/threads/:id {title}` and receive titles with `thread.updated`.

**ccx → Claude.** A title set in ccx (`PATCH {title}`, Claude's `rename_thread`) names the thread's active session:

| The session's claude | What the daemon does |
|---|---|
| runs in the thread's own pane, idle at an empty prompt (status `idle`/`done`, no pending permission, the screen shows an empty input box; in a terminal tab the thread's claude is the foreground job) | types `/rename <title>` through the same gated injection as prompts sent with `asCommand` |
| runs but is busy (working, a dialog or permission prompt, text in the input box, suspended or behind another job) | queues it (the latest title wins) and applies it when the thread is next idle (a few retries every 3 s in between) |
| ccx starts claude for the thread (open, resume, take over, a new thread or fork with a title the user gave) | passes `--name=<title>` instead |
| none runs it (no window, a placeholder, exited, a terminal tab at its shell prompt) | appends the two lines above to the transcript, only when nothing writes it: not open elsewhere, no live claude reported it through hooks, no claude in its folder on that session or on one ccx cannot tell, written more than 8 s ago, ending in a complete line. Otherwise it stays queued |

Nothing is ever typed into a shell, another program, a dialog or a busy turn. Terminal tabs never get `--name` (ccx
starts a shell there).

**Claude → ccx.** When a `custom-title` of a thread's active session is read from its transcript (`/rename` in the
TUI, `--name`, a rename in another terminal), the thread takes it as its title with `titleSource: "user"` and
`thread.updated` is published. Ignored: the value ccx sent itself (or an older one ccx sent, arriving late), the same
name again (Claude re-appends it every turn), the first name seen in a transcript that already existed when the daemon
started unless a `/rename` came with it, Claude's automatic fork names (`… (Branch)`, `… (Branch 2)`), and a name ccx
is about to replace (a queued title wins). An `ai-title` only feeds the automatic titles of §Q8 (it never replaces a
`user` title). Claude may make a name unique among its live sessions (`fix cart 2`); the thread then shows that name.

### Q9. Prerequisites: "Service running" vs "Ready to start Claude" (P1 #9)

tmux, claude and git are checked the way the daemon runs them (its PATH), with versions and whether claude is
signed in (from Claude Code's `~/.claude.json`, `$CLAUDE_CONFIG_DIR/.claude.json`, or `ANTHROPIC_API_KEY` /
`CLAUDE_CODE_USE_BEDROCK` / `CLAUDE_CODE_USE_VERTEX`; credentials in the Keychain are never read).

**Settings-based auth (QA 2026-12-15 P1).** The same keys in the `env` block of Claude Code's settings, or an
`apiKeyHelper`, count too: `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`), the managed
settings, and each registered project's `.claude/settings.json` / `.claude/settings.local.json`. These files are only
read, and only for whether a key is present (no value is kept or logged). `claude.signedIn` is now
`true | false | "unknown"`: `"unknown"` when a file could not be read or parsed (show "Sign-in unverified", never a
Sign In banner; `ready.claude` stays true); `false` only when nothing configures auth. A turn that completes through
ccx (a Stop hook with an assistant message) sets `signedIn: true` and `signInVerified: true` for the daemon's
lifetime, so a working setup never keeps a sign-in warning.

#### `GET /v1/health` (changed: new optional fields)

```json
{"ok": true, "version": "0.2.0", "…": "…",
 "ready": {"service": true, "claude": false},
 "prerequisites": {
   "tmux":   {"name": "tmux", "ok": true, "path": "/opt/homebrew/bin/tmux", "version": "3.6a", "minVersion": "3.2"},
   "claude": {"name": "claude", "ok": true, "path": "/Users/me/.local/bin/claude", "version": "2.1.346",
              "signedIn": false, "problem": "Claude Code is not signed in.",
              "fix": "Run `claude` once in a terminal and sign in."},
   "git":    {"name": "git", "ok": true, "path": "/usr/bin/git", "version": "2.50.1"},
   "checkedAt": 1797269717015}}
```
- `ready.service`: the daemon answers (always true here). `ready.claude`: tmux and claude are usable and claude is not
  known to be signed out: new Claude threads will start. Show "Service running" and "Ready to start Claude" as two
  separate checks; when `ready.claude` is false list each `prerequisites.*` with `ok: false` (or `signedIn: false`)
  with its `problem` and `fix` (`brew install tmux`, `brew upgrade tmux`, the Claude Code installer, `xcode-select
  --install`, "run `claude` once and sign in").
- `Prerequisite`: `{name, ok, path?, version?, minVersion?, signedIn?, signInMethod? ("claude.ai" | "api_key" |
  "bedrock" | "vertex"), problem?, fix?}`. `signedIn` absent: cannot tell.
- Checked a moment after start and every minute; `prerequisites` is absent until the first check finished (then
  `ready.claude` is false).

#### Out of terminals (QA 2026-12-15 P2)

Every tmux pane holds one pseudo-terminal of the Mac. When none is left, tmux answers `fork failed: Device not
configured`; creating a thread, a terminal or a child terminal (or starting one) then answers **503 `unavailable`**
"the Mac has no free terminal left (tmux: …): too many shells are open. Close shells you no longer use (End Shell, or
`exit` in them …), then try again" instead of a 500. `GET /v1/health` → **`shells: {live, checkedAt}`** (new): ccx's
live panes (threads, placeholders, child terminals, lane shells), counted every 10 s off the request path. Show it
with the error and offer to end idle shells.

#### `POST /v1/prerequisites` (new, no body) → `PrerequisitesResponse` `{prerequisites, ready}`

Checks again now: the **Recheck** button after the user installed something or signed in.

#### `ccx setup --json` (changed: new fields)

`prerequisites` (same shape, checked with the PATH the LaunchAgent gives the daemon) and `ready: {service, claude}`
(`service`: the daemon answered with this build). `ok` still means "the service is installed and running"; a missing
tool does not make setup fail, it makes `ready.claude` false. The text output lists tmux / claude / git and the two
readiness lines.

---

## 8. Branches

Capabilities `branches` and `worktrees` in `GET /v1/health`. Repo projects only; workspace projects are §9.

### Choosing / naming the branch of a new worktree — `POST /v1/threads`

The new-worktree flow is a filterable branch combobox: pick an existing branch, or type an unknown name →
"+ Create new branch" → "Create from" (base) picker. `CreateThreadRequest`:

| Field | Meaning |
|---|---|
| `branch` | New branch name, validated with `git check-ref-format --branch` (400 `invalid branch name "…"`); 409 `branch X already exists (choose it as an existing branch instead)`. Default: `<CCX_BRANCH_PREFIX><title slug>` (no prefix by default: "Fix login redirect" → `fix-login-redirect`), numbered (`-2`, `-3`) when taken locally or on a remote |
| `baseRef` | Where the new branch starts (default: the project folder's HEAD). Not with `useExistingBranch` |
| `useExistingBranch` (new) | Check out the existing branch `branch` instead of creating one. A local branch as is: 409 `branch X is already checked out in <path>` when a worktree (or the project folder) has it. A remote-tracking branch (`origin/x`, or plain `x` when exactly one remote has it and no local `x` exists): a local `x` that tracks it is created (409 `a local branch x already exists: choose it instead of origin/x`; 409 when several remotes have it). **ccx owns the worktree but never that branch**: deleting the thread never deletes it |
| `fetch` (new) | `git fetch <remote> <branch>` first (at most 20 s, never prompts): the base `origin/x`, or the remote branch for `useExistingBranch`. Without `baseRef` the new branch starts from the freshly fetched `origin/<default branch>`; a local base (`main`) is refreshed as `origin/main` too, and the new branch starts from `origin/main` when the local `main` is only behind it; with commits of its own the local `main` stays the base. Offline / a failed fetch → **503 `unavailable`** "could not fetch origin/main (…): check the network, or create it without fetch; nothing was created"; a branch the remote does not have → 404 |
| `worktreePath` (new) | Open the thread in an existing worktree of the repository (made outside ccx, or the project folder itself). See "Worktrees made outside ccx" below |

`branch` / `baseRef` / `useExistingBranch` imply `worktree: true`; with `worktree: false` they (and `fetch`) are 400.

**Worktree folder:** named after the branch: `<worktree root>/<repo>/<branch as a folder name>` (`feature/Login` →
`feature-login`; lowercase, `[a-z0-9._-]`), numbered `-2`, `-3` when the folder exists, is registered in git or used
by another thread. (Before: `<title slug>-<6 id chars>`.) Folders are **never renamed automatically** when the
branch changes (running processes, Claude's cwd-keyed session lookup, `node_modules`/venv absolute paths would
break); see `move-worktree` below for the explicit action.

**Setting:** `CCX_BRANCH_PREFIX` (e.g. `ccx/` → `ccx/fix-login-redirect`, folder `ccx-fix-login-redirect`); default
none. `ccx setup` carries it into the LaunchAgent like `CCX_WORKTREE_ROOT`.

### `GET /v1/projects/:id/branches[?q=&title=&limit=]` (new) → `ListBranchesResponse`

```json
{"projectId": "prj_01…", "defaultBranch": "main", "currentHead": "main", "suggested": "fix-login-redirect",
 "truncated": false,
 "branches": [
  {"name": "main", "isRemote": false, "upstream": "origin/main", "checkedOutAt": "/Users/me/src/shop",
   "commit": "4f2…", "lastCommitAt": 1797269700000, "subject": "Merge pull request #12"},
  {"name": "fix-cart", "isRemote": false, "checkedOutAt": "/Users/me/src/.ccx-worktrees/shop/fix-cart",
   "threadId": "thr_01…", "commit": "9ab…", "lastCommitAt": 1797269600000, "subject": "cart: round totals"},
  {"name": "feature", "isRemote": false, "checkedOutAt": "/Users/me/src/shop-feature", "external": true, "commit": "…"},
  {"name": "origin/release", "isRemote": true, "remote": "origin", "localName": "release", "hasLocal": false,
   "commit": "…", "lastCommitAt": 1797260000000, "subject": "release 1.2"}]}
```

- Local branches first, then remote ones; each group most recent commit first. `origin/HEAD` is left out.
- `q`: fuzzy filter (prefix > substring > word start > subsequence; `rmt` finds `origin/remote-only`), best match first.
- `limit`: default 200, max 1000; `truncated` when more matched.
- `checkedOutAt`: the worktree (or the project folder) that has the branch: it cannot be checked out again (409).
  `threadId`: the thread working there. `external`: a linked worktree ccx did not create → offer **"Open thread in
  <folder>"** (`worktreePath`) instead of a disabled row.
- `remote` / `localName` / `hasLocal` (remote branches): picking `origin/x` creates the local `x`; when `hasLocal`,
  pick the local one instead.
- `defaultBranch`: `origin/HEAD`, else main / master / develop (the local name when it exists, else `origin/<name>`):
  preselect it as the base. `currentHead`: the project folder's branch (its commit when detached).
- `suggested` (with `title`): a free new branch name for that title (prefix, slug, numbered): prefill it.
- Workspace project → 400.

### Branch changes inside a worktree are tracked (`Thread.branch`)

When Claude (or the user) runs `git branch -m`, `git switch`, `git checkout -b` … in a thread's worktree,
`Thread.branch` follows and a `thread.updated` is published: right after a PostToolUse Bash hook whose command
mentions `git … branch|switch|checkout|…` (~300 ms), and by a HEAD read of every thread worktree every 15 s
(folders without access are skipped). Before a delete (and its preview) the branch is read again.

| What happened | `branch` | `ownsBranch` |
|---|---|---|
| ccx's branch renamed in that worktree (old name gone; the reflog of the new name records the rename, or with reflogs off its tip descends from the creation commit) | new name | stays **true** |
| switched to another branch that already existed (or created one with `checkout -b`) | that branch | false while it is checked out (the ccx branch is not deleted by a thread delete then) |
| switched back to ccx's branch | it | true again |
| detached HEAD | absent | false; `ownsWorktree` unchanged |

**Ownership record** (store v13): `ownsBranch` is no longer inferred from the branch name. ccx records, per thread,
the branch it created (by its current name, moved on renames) and the commit it was created at. Migration: existing
rows keep the branch they already owned (whose evidence was the `ccx/<slug>-<id>` name); everything else stays not
owned. `Thread.ownsBranch` = ccx created the branch **and** it is the one checked out now.

### `POST /v1/threads/:id/rename-branch` (new) — `RenameBranchRequest {name}` → `{thread}`

`git branch -m` of the branch checked out in the thread's own worktree (never the project folder's: 409). 400 for an
invalid name, 409 when the name exists or HEAD is detached. ccx's branch stays ccx's. MCP: **`rename_branch(name)`**
(Claude can name its branch once the task is clear).

### `POST /v1/threads/:id/move-worktree` (new) — `MoveWorktreeRequest {name?}` → `MoveWorktreeResponse`

"Rename folder to match branch". `name` default: the current branch as a folder name. `git worktree move` within the
same parent folder; `thread.worktreePath` / `cwd` follow; the ownership record is per thread (not per path), so
nothing else changes. `{"thread": {…}, "from": "…/fix-login-ab12cd", "to": "…/fix-login-redirect", "moved": true}`
(`moved: false`: it already had that name). Refused with 409 and a sentence for people when:

- Claude runs in the thread ("Claude is running in this thread: quit it (/exit) first, then rename the folder"), a
  terminal tab has claude or another program in the foreground (only an idle shell prompt is fine; it gets a fresh
  shell in the new folder), or the session is open in another terminal;
- another thread (e.g. a fork sharing it) or a lane uses the folder; a folder with that name exists;
- ccx did not create the folder, or the thread runs in the project folder.

400 for a name outside `[a-z0-9._-]`. A dormant / exited window is closed; opening the thread starts
`claude --resume <session>` in the new folder. **Transcripts are not copied or moved**: `claude --resume <id>`
finds a session from any folder (ADR 0001 D1, verified twice: resumed lines are appended to the original
project's transcript), while a copy would create duplicate session ids. Folder access is required for both paths
(503 otherwise).

### Delete: explicit choices (changed) — `DELETE /v1/threads/:id`

The client shows **one** confirmation with two checkboxes ("Remove the folder", "Delete the branch"), prefilled from
the preview's `defaultChecked`, and sends the choices. Body `DeleteThreadRequest` (optional; the same keys work as
query parameters `?removeWorktree=true&deleteBranch=false&discardChanges=true`; the body wins):

| Key | Default when absent | Rules |
|---|---|---|
| `removeWorktree` | owned && clean && no unique ignored files && not shared && still a linked worktree of the repo | a folder ccx did not create → **400**; dirty, or holding git-ignored files Git cannot restore (`ignoredFiles`, e.g. `.env.local`), without `discardChanges` → **409 `worktree_dirty`** ("… has 2 uncommitted changes: keep the folder, or discard them (discardChanges)"); shared with another thread / no longer the checkout → 409 |
| `deleteBranch` | owned && merged && its worktree is removed | merged needs **proof**: the default branch (local, or `origin/<default>`) contains the branch tip. A gone upstream (`[gone]`) is **not** proof (QA 2026-12-15 P0: a PR branch deleted on the remote can still carry local commits nobody merged), so it is never checked by default. An unmerged owned branch is deleted only with `branchTip` = the tip the preview showed (`branch.commit`), else **409 `branch_unmerged`** and nothing changes; a branch ccx did not create (an existing branch the user chose, or one switched to) → **400**; asking while the folder stays → 409 |
| `branchTip` (new) | | the commit id from `branch.commit` of the preview; also `?branchTip=` |
| `discardChanges` | false | removing a dirty worktree discards its changes |
| `?force=true` (legacy) | | all three true, for what ccx owns only (never an error for the rest) |

So with no choices: a clean worktree goes, a dirty one stays (no question, no 409), a merged ccx branch goes, an
unmerged one stays. Closing a tab is client-only.

**Merged-ness is checked again when the delete runs** (and once more right before `git branch -D`, after the folder
is gone): a branch that gained commits since the preview, or lost its proof, stays (`branch.action: "keep"`,
`reason: "unmerged"` in the response) unless the request carries exactly its current tip as `branchTip`. With a
stale `branchTip` the delete answers 409 `branch_unmerged` ("branch x changed since the preview …"): fetch the
preview again and ask again. Project removal applies the same rule per thread.

`GET /v1/threads/:id/delete-preview` takes the same query parameters and shows exactly that delete:

```json
{"threadId": "thr_01…", "title": "Fix cart", "kind": "task", "closesTab": true, "processes": [],
 "worktree": {"path": "/Users/me/src/.ccx-worktrees/shop/fix-cart", "action": "remove", "owned": true,
   "defaultChecked": true, "dirtyFiles": 0,
   "reasonText": "ccx created this folder for the thread; it is removed (nothing uncommitted)."},
 "branch": {"name": "fix-cart", "action": "keep", "reason": "unmerged", "owned": true, "defaultChecked": false,
   "merged": false, "aheadBy": 2, "reasonText": "Branch fix-cart stays: 2 commits not merged."},
 "mainRepoTouched": false, "conversationKept": true, "requiresForce": false, "childrenMovedToTopLevel": []}
```

- `worktree.owned` / `branch.owned`: only owned items can be checked; show the others disabled with `reasonText`.
- `worktree.dirtyFiles`: when > 0 and the user checks "Remove the folder", send `discardChanges: true` (say "2
  uncommitted changes will be lost").
- `worktree.ignoredFiles` (new, QA 2026-12-15 P1): git-ignored files in the folder that are not likely build output
  (`.env.local`, local data; at most 100, `ignoredCount` is the total). `git status` calls the folder clean, but Git
  cannot restore them: the folder is **kept by default** (`reason: "ignored_files"`), and checking "Remove the
  folder" needs `discardChanges: true` (say ".env.local will be lost"; offer Reveal in Finder to move it first).
  `worktree.buildOutput` lists the ignored entries that are likely reproducible (`node_modules/`, `dist/`, `build/`,
  `.next/`, `target/`, `.cache/`, `__pycache__/`, `coverage/`, ccx's own `.ccx/` exports, …): they never block the
  default.
- `worktree.looseCommits` (new): commits only this folder knows: on a detached `HEAD`, or never pushed in a submodule. The
  folder is **kept by default** (`reason: "unmerged"`), and removing it needs `discardChanges: true` (say "2 commits on no
  branch will be lost").
- `branch.aheadBy` / `merged`: when the user checks "Delete the branch" on an unmerged one, say "2 commits not merged"
  and send `branchTip: branch.commit`. `aheadBy` is the smallest count over the local default branch and
  `origin/<default>`; `merged: true` only when one of them contains the tip.
- `requiresForce` / `blocked` now mean: these choices would be refused (never with the defaults).
- New reason `kept` (the user unchecked it); `changed` now only means the folder was replaced (a branch switch is
  tracked instead).

Project delete (`DELETE /v1/projects/:id?force=true`) applies the defaults per thread: dirty folders and unmerged
branches stay (`keptPaths`, `branch.reason`), clean folders and merged ccx branches go (merged with proof, checked
when each thread's turn comes).

### Long project removal is a job (QA 2026-12-15 P1) — `202 Accepted`, `GET /v1/jobs/:id`, `job.updated`

Removing a project with many threads (195 in the QA run) can take longer than a client keeps its connection open:
the work finished but the client never got a status or a receipt. Now `DELETE /v1/projects/:id?force=true` waits
about **1 s**:

- finished in time → **200** `DeleteProjectResponse`, exactly as before;
- still running → **202** `JobAccepted` `{"jobId": "job_01…", "job": {…}}`, and the removal goes on.

`Job` `{id, kind: "project.delete", state: "running" | "succeeded" | "failed", projectId?, createdAt, updatedAt,
finishedAt?, progress: {done, total, current?}, result?: DeleteProjectResponse, error?: {code, message}}`.
Every change is published as event **`job.updated`** `{job}`; **`GET /v1/jobs/:id`** returns it (404 when unknown
or older than 24 h). The final receipt (`result` / `error`) is stored in the daemon's database for **24 h**, so a
client that disconnected (or a daemon restart: a job still running then ends `failed`, `unavailable`) can fetch it.
Clients must handle both 200 and 202: on 202 show progress (`done` / `total`, `current`), then the receipt from
`job.result`; on `failed`, reconcile with `GET /v1/state` (what was removed before the failure stays removed) before
offering Retry. `ccx project rm` follows the job by itself. Capability `jobs`.

### Worktrees made outside ccx

`git worktree add ../shop-feature` (or a tool) makes worktrees anywhere. They now belong to their repository's
project:

- **Outside sessions** in such a folder are attached to the repo project (matched by the worktree's main checkout,
  from its `.git` file, like `git rev-parse --git-common-dir`), not only sessions inside the project folder.
- **Adding a project** with a linked worktree folder registers (or finds) the **main repository's** project, never
  a second project; open the worktree itself with `worktreePath`.
- **`StateSnapshot.worktrees`** (`ProjectWorktree[]`) and event **`project.worktrees`** `{projectId, worktrees}` (the
  full new list of that project, sent when anything changed: refreshed every 30 s, ~300 ms after a Bash command
  mentioning `worktree`, and when a thread of the project is created or deleted). `GET /v1/projects/:id/worktrees`
  reads one project now. Every linked worktree but the project folder:
  `{projectId, path, branch?, head, dirty?, ownedByCcx, threadIds}`. Show external ones (`ownedByCcx: false`,
  `threadIds: []`) even with no Claude running, with "Open thread here".
- **`CreateThreadRequest.worktreePath`**: a thread in that folder (must be a linked worktree of the repository, or
  the project folder; else 400 / 404). `branch` is its branch; `ownsWorktree` / `ownsBranch` are absent, so deleting
  the thread never removes the folder or deletes the branch. Not combinable with `worktree` / `branch` / `baseRef` /
  `useExistingBranch` / `fetch` (400).

```http
POST /v1/threads
{"projectId": "prj_01…", "worktreePath": "/Users/me/src/shop-feature", "title": "Feature"}
```

## 9. Workspaces (ADR 0003): symlinked child repos, lanes on delete

A workspace like `~/ws` with `CLAUDE.md`, `.claude/skills` and child repos that are **symlinks** (e.g. to
`~/Desktop/test/<repo>`), where a skill creates lanes with `git worktree add <root>/.worktrees/<repo>-<no>`:

- **Matching:** a session whose cwd is a child repo by its realpath (`~/Desktop/test/auth-api`), or a lane of one
  wherever it lives (`<root>/.worktrees/…` or anywhere else), is attached to the workspace (before: only cwds under
  the workspace root path).
- **Folder access:** symlinked children are followed only when their target folder is accessible; their protected
  folders (e.g. Desktop) are probed like project folders and listed in `health.folderAccess`. Nothing on the event
  loop touches a protected folder before that.
- **Lanes** of a child repo are listed wherever the worktree lives (`git worktree list` of the child).
- **Deleting a workspace thread** still touches nothing by default. `delete-preview` now lists the lanes attributed
  to the thread as `lanes: [DeleteLanePlan]`:
  `{laneId, path, repo, branch?, action: "keep", branchAction: "keep", defaultChecked: false, dirtyFiles, aheadBy?,
  merged?, pushed?, reasonText}` (`pushed`: its upstream contains the tip). `defaultChecked` is always false: the
  session or a skill made them, not ccx. `DELETE` body: `removeLanes: [laneId]` (remove those lane worktrees;
  dirty ones need `discardChanges`, else 409 `worktree_dirty`) and `deleteLaneBranches: [laneId]` (their branches
  too, also unmerged: an explicit choice; each must also be in `removeLanes`, else 400). Only lanes attributed to
  that thread (else 400); never a child repo's main checkout. `DeleteThreadResponse.lanes` reports what happened.

```http
DELETE /v1/threads/thr_01…
{"removeLanes": ["lane_0123456789abcdef"], "deleteLaneBranches": ["lane_0123456789abcdef"]}
```

### Child repos apart from lanes (QA 2026-12-15 P2)

`Project.childRepos` (absolute paths) and `Project.childRepoCount` (new, optional, workspace projects only, observed
by the lane scan, not stored): the git repositories directly inside the workspace folder, whether or not a lane
exists in them. They are in `GET /v1/state` and in `project.updated` (published when the set changes, and with a
rename). Subtitle: "3 repos · 1 lane" (count lanes from `lanes` with that `projectId`), never repos-with-lanes as
"repos".

### 13. Files of the daemon's Mac, for another Mac (`files`)

A paired Mac running the app works on this Mac's threads: its folder picker, ⌘-clicked Markdown files and dropped
files must use this Mac's files. A paired device can already open a shell here, so these routes add no access; they
spare typing `ls`, `cat` and `base64`. Both listeners, the Mac's token or a device token; paths are absolute or start
with `~` (the daemon user's home); relative paths are 400.

- `GET /v1/fs/list?path=&hidden=1` → `DirListResponse {path, parent?, home, entries: DirEntry[], truncated}`. Folders
  first, then natural name order; symbolic links reported as what they point to (broken ones left out); dot files only
  with `hidden=1`; at most `FS_LIST_MAX` (5000) entries. 404 missing, 400 not a folder, 403 not allowed.
- `GET /v1/fs/stat?path=` → `PathStatResponse {path, kind: dir|file, size, modifiedAt}`; 404 when missing (resolve a
  ⌘-clicked relative link by trying each candidate folder).
- `GET /v1/fs/file?path=` → the bytes (`application/octet-stream`) with an `ETag` from the file's date, size and inode;
  `If-None-Match` with that tag → 304, so a reader can poll every second cheaply. 413 above `FS_FILE_MAX_BYTES` (25 MB).
  With `download=1` it is sent from the disk as the client takes it, up to `FS_DOWNLOAD_MAX_BYTES` (2 GB): a video.
- `POST /v1/uploads?name=&threadId=` with the raw bytes as the body → 201 `UploadResponse {path, name, size}`. Saved as
  `$CCX_HOME/uploads/<threadId or drops>/<ms>-<random>/<name>` (the name made safe: last component, no control
  characters, no leading dot), mode 0600 in 0700 folders. Streams to disk; 413 above `UPLOAD_MAX_BYTES` (50 MB), the
  partial file removed. Removed `UPLOAD_KEEP_DAYS` (7) days later (checked at start and every 6 hours). The client
  types `path` into the terminal, as for a local drop.

The listeners now accept request bodies up to `UPLOAD_MAX_BYTES`; JSON routes still refuse more than 4 MB, and nothing
is read before authentication.

## 14. A reply while Claude writes it (`transcript.partial`)

`transcript.appended` carries whole messages, so a long reply used to appear all at once. `transcript.partial` carries
the main agent's text on the way there:

```json
{"type": "transcript.partial", "payload": {"threadId": "thr_…", "sessionId": "…", "messageId": "…", "part": 0,
 "text": "Whole lines of Markdown\n", "final": false}}
```

- `part` counts from 0 for each message. Append `text` only when `part` is the next one; after a gap show nothing and
  wait for the finished message.
- When you connect halfway through a turn (thread `working` or `needs_input`), the events socket sends you the reply
  so far once, with `whole: true`: `text` is all of parts 0 to `part`. Replace what you hold with it; the next part is `part` + 1. Older apps drop it as a gap.
- The finished message still arrives as `transcript.appended` and is the truth. Its `uuid` is unrelated to
  `messageId`: replace the live text when an `assistant_text` starts with it. Either can arrive first.
- A turn that ends without `final: true` was interrupted: drop the live text.
- Source: Claude Code's `MessageDisplay` hook, 2.1.152 or newer, in threads Undercut launched (`launch-settings.json`
  only, never the global hooks). Other threads keep getting whole messages. Text comes in finished lines, at most
  about 12 events a second for each thread, and is not stored.

## 15. Read state (`thread.unread`)

`Thread.unread` `{at, text?}` is there while nobody has looked at the thread since Claude last finished a turn (`text`:
the last line of its reply) or stopped by itself (no `text`; nor is there one when no hook told of the turn's end: an API
error, or the daemon was not running). It is stored, and the same for every app.

- `PATCH /v1/threads/:id {"read": true}` clears it; so do a new turn and `done: true`. Send it when the thread is on
  screen in the window in use. Setting or clearing it sends `thread.updated` and does not move `updatedAt`.
- Threads Undercut did not start never get it, nor do turns that ended before this version.
- Other housekeeping does not move `updatedAt` either: title, pin, icon, ports, tmux ids, `openElsewhere` and
  `permissionMode`. A status, a note, a new session or a moved branch does.

## 16. Pull requests of a thread's branches (`pullRequests`)

`StateSnapshot.pullRequests` lists the threads that have any; `thread.pullRequests` brings one thread's full list when it
changed (empty: none any more). Both are absent from older daemons, and older clients skip the event.

```json
{"type": "thread.pullRequests", "threadId": "thr_…", "payload": {"threadId": "thr_…", "pullRequests": [
 {"number": 128, "title": "Add login", "url": "https://github.com/acme/shop/pull/128", "state": "open",
  "checks": "running", "repository": "acme/shop", "branch": "feature/login"}]}}
```

- `state`: `open`, `draft`, `merged`, `closed`. `checks`: `running`, `passed`, `failed`; absent when there are none.
- The most relevant first: open, draft, merged, closed, then the newest. A repo thread has at most one (of
  `Thread.branch`); a workspace thread one for each of its lanes that has one.
- A pull request belongs to a branch when its head is that branch in the repository the branch is pushed to (for a fork,
  it is looked for in the repository it was forked from too). Never for the default branch, never another fork's branch of
  the same name, and not one that was merged or closed before the thread began, unless its last commit is the branch's.
- Source: one `gh api graphql` query for each repository, read-only, with the user's own sign-in and a 15 s limit. Asked
  for a new branch, after a push or `gh pr …` (3 s and 30 s later), at a turn's end (once a minute at most), every 5
  minutes (1 minute while checks run) while a thread of the repository worked within the last 2 hours, and when an app
  connects and an open one was last read over 30 minutes ago. Not stored.
- Without `gh`, signed out, offline, or a remote that is not on github.com: no error, nothing to show.
- Swift: `EventType.threadPullRequests`; the memberwise initializers of `EventPayload` and `StateSnapshot` gained
  `pullRequests:`.

## 17. Files a thread changed (`thread.changes`)

`GET /v1/threads/:id/changes` → `ThreadChangesResponse {threadId, changes?}`; no `changes` when the thread's folder is not
in a git repository (a workspace's root).

```json
{"threadId": "thr_…", "changes": {"folder": "/Users/me/work/shop", "branch": "feature/login", "base": "main",
 "files": [{"path": "src/login.ts", "added": 40, "removed": 3, "uncommitted": true}, {"path": "logo.png"}],
 "fileCount": 2, "added": 40, "removed": 3, "uncommitted": {"files": 1, "added": 12, "removed": 0}, "readAt": 1766400000000}}
```

- `fileCount`, `added`, `removed` and `files` compare the files as they are now (commits, uncommitted and untracked work)
  with the point where the branch left `base`. `base` is the default branch; of its local copy and `origin/`'s, whichever is
  nearer counts, so a local `main` that is behind adds nobody else's work. On the default branch itself it is
  `origin/<name>`, and without that copy the numbers are the uncommitted work alone.
- `files`: by path, at most 500 (`fileCount` counts all). A binary file has no counts. `partial`: git answered more than
  4 MB, or an untracked file is over 1 MB: the counts are at least this much.
- Read-only git (no index refresh, no external diff, no fsmonitor), at most 10 s a command. Nothing runs until a client
  asks. Requests at the same time share a read; an answer is kept for 3 s, or until the thread's status changes. Ask when
  the numbers come on screen and when a turn ends; there is no event.
- Swift: new types only (`ThreadChangesResponse`, `ThreadChanges`, `ChangeCount`, `ChangedFile`).

## Client checklist (Branches, Workspaces)

- New capabilities: `branches`, `worktrees`, `workspace.laneDelete`.
- New types: `BranchInfo`, `ListBranchesResponse`, `RenameBranchRequest`, `MoveWorktreeRequest/Response`,
  `DeleteThreadRequest`, `DeleteLanePlan`, `ProjectWorktree` (`project.schema.json#/$defs`), `ListWorktreesResponse`;
  event `project.worktrees` (**Swift: new `EventType` case `.projectWorktrees`**; the merged `EventPayload` gained
  `worktrees`); error code `worktree_dirty` (**Swift: new `ErrorCode` case**).
- Changed: `CreateThreadRequest` + `useExistingBranch`, `fetch`, `worktreePath`; `DeleteWorktreePlan` + `owned`,
  `defaultChecked`, `dirtyFiles`, `reasonText`, reason `kept`; `DeleteBranchPlan` + `owned`, `defaultChecked`,
  `merged`, `aheadBy`, `reasonText`, reason `kept`; `ThreadDeletePreview.lanes`, `DeleteThreadResponse.lanes`;
  `StateSnapshot.worktrees`. Generated Swift memberwise initializers of these changed (`nil` is fine for optionals).
- Routes: `projectBranches`, `projectWorktrees`, `renameBranch`, `moveWorktree`; `deleteThread` takes a body.
- `Thread.branch` can change (or disappear: detached) at any time: render it from `thread.updated`.
- Do not assume the branch name contains `ccx/` or the thread id; do not derive ownership from names.

---

## 10. Groups

Capability `groups`. User-made sections of a project's threads (one level, no nesting): "Auth", "Release 2.3".
The **"Done" bucket is not a group**: clients derive it from `Thread.status == "done"` (a done thread keeps its
`groupId`, so reopening it puts it back where it was).

### `ThreadGroup` (`project.schema.json#/$defs/ThreadGroup`, Swift `ThreadGroup`)

```json
{"id": "grp_01m9…", "projectId": "prj_01m9…", "name": "Auth", "color": "violet", "order": 0, "collapsed": false,
 "createdAt": 1797269728754}
```

- `color`: `ThreadGroupColor`, a fixed palette: `violet`, `pink`, `teal`, `blue`, `orange`, `green`, `yellow`,
  `gray` (clients pick their own shade per name).
- `order`: position among the project's groups, always `0..n-1` without gaps (the daemon rewrites it on create, move
  and delete). Sort by it.
- `collapsed`: stored by the daemon so the Mac and the phone show the same sections collapsed.
- `name`: single line, 1–100 characters, unique per project ignoring case (409 `conflict` otherwise).
- The Swift type is `ThreadGroup`, not `Group`: `Protocol.swift` is compiled into the apps, where a `Group` type would
  shadow SwiftUI's `Group`.

### `Thread.groupId` (new, optional)

Absent = ungrouped. **Forks follow their root:** a thread's `groupId` is always the group of the root of its tree
(the thread at the top of its `parentThreadId` chain). A new fork (app, MCP, `/fork` in the TUI) is in its root's
group; nesting a thread under another (`PATCH … {parentThreadId}`) puts it, and everything below it, in that tree's
group; moving a thread to the top level keeps the group it is in; when a root is deleted its children (now roots)
keep the group.

### Routes

| Route | Body → answer | Events |
|---|---|---|
| `GET /v1/projects/:id/groups` | → `ListGroupsResponse {projectId, groups}` (by `order`) | |
| `POST /v1/projects/:id/groups` | `CreateGroupRequest {name, color?}` → **201** `GroupResponse {group}`; last in order; default color: the first palette color no other group of the project uses | `group.created` |
| `PATCH /v1/groups/:id` | `UpdateGroupRequest {name?, color?, order?, collapsed?}` (at least one key) → `GroupResponse`. `order`: move to that index (0 = first; larger = last), the others shift. A no-op publishes nothing | `group.updated` for the group and for every group whose `order` shifted |
| `DELETE /v1/groups/:id` | → `DeleteGroupResponse {groupId, projectId, threadIds}`: its threads become ungrouped, **never deleted** | `thread.updated` per thread, then `group.deleted`, then `group.updated` for groups that closed the gap |
| `PATCH /v1/threads/:id` | `UpdateThreadRequest.groupId`: a group id of the **same project** (else **400**, nothing changes) or `null` (ungroup). Moves the thread's whole tree (its root and every thread below it), also when called on a fork. Applied after `parentThreadId` in the same request. Already there: the thread is answered, nothing published | `thread.updated` for every thread whose group changed |
| `POST /v1/threads` | `CreateThreadRequest.groupId`: the new thread's group (same project, else 400 and nothing is created) | `thread.created` carries it |

Errors: 400 `bad_request` (invalid body, blank name, unknown color, a group of another project, an unknown group in
a thread request), 404 `not_found` (unknown project/group in the group routes), 409 `conflict` (name taken).

`StateSnapshot.groups` (new, optional): every project's groups. Deleting a project deletes its groups without
`group.deleted` events (`project.deleted` covers everything keyed by the project). Store migration v14.

```http
PATCH /v1/groups/grp_01m9…
{"order": 0, "collapsed": true}
```

### Events (new) — `group.created` / `group.updated` `{group}`, `group.deleted` `{groupId, projectId}`

Replace the group on created/updated; drop it on deleted (its threads already arrived ungrouped).

### MCP and CLI

- MCP `set_group(name)`: puts the current thread (its tree) into the project's group of that name (ignoring case),
  creating it when missing; `""` ungroups.
- CLI: `ccx group ls [project]`, `ccx group add <project> <name> [--color c]`, `ccx group rename <group> <name>`,
  `ccx group color <group> <color>`, `ccx group rm <group>` (`--project p` when a name exists in several projects);
  `ccx thread group <thread> <group>|--none`; `ccx thread new … --group <group>`.

### Client checklist (Groups)

- **Swift exhaustive switches**: `EventType` gained `.groupCreated`, `.groupUpdated`, `.groupDeleted`
  (`apps/ios/Ccx/Data/DaemonClient.swift` `DaemonEvent.init(event:)` will not compile until it handles them). The
  merged `EventPayload` gained `group` and `groupID`.
- New types: `ThreadGroup`, `ThreadGroupColor`, `ListGroupsResponse`, `CreateGroupRequest`, `UpdateGroupRequest`,
  `GroupResponse`, `DeleteGroupResponse`. Changed: `Thread.groupID` (memberwise initializer gained `groupID:`),
  `StateSnapshot.groups` (initializer gained `groups:`), `CreateThreadRequest.groupID`, `UpdateThreadRequest.groupID`.
- `UpdateThreadRequest.groupId` is `String?` in Swift, whose synthesized encoder omits nil: "ungroup" needs a
  hand-written body `{"groupId": null}` (like `parentThreadId: null`).
- Routes (`ROUTES`): `projectGroups`, `createGroup`, `updateGroup`, `deleteGroup`.
- Dragging a fork into a group moves its whole tree; render forks under their root, never in another group.

---

## 11. Child terminals (bottom drawer) and automatic size control

Capabilities `terminals` and `pty.autoSize`. A thread can own any number of extra shells, shown VS Code-style in a
drawer under its terminal: `npm run dev`, a test watcher, a scratch shell. Phones can create and use them too.

### `AuxTerminal` (`thread.schema.json#/$defs/AuxTerminal`)

```json
{"id": "trm_01m9…", "threadId": "thr_01m9…", "title": "pnpm dev", "cwd": "/Users/me/src/shop",
 "command": "pnpm dev", "ports": [5173], "createdAt": 1797269728754}
```

| Field | Meaning |
|---|---|
| `id` | `trm_…`; also its tmux window name (`tmux -L ccx`, session `ccx`, window option `@ccx_kind aux`) |
| `title` | Follows the foreground job (`pnpm dev`; at the prompt `zsh — shop`) until renamed; `userTitle: true` after a rename. A job titles the terminal only after two consecutive samples (~3 s), so `ls` does not; while a loop typed at the prompt runs, the title stays the job that repeats (its head, e.g. `node --test …` rather than `sleep 30`) until the shell is back at its prompt |
| `cwd`, `laneId?` | Where the shell started: the thread's folder, a folder inside it, or a lane (ADR 0003) of the project |
| `command?` | The foreground job while one runs; absent at the prompt |
| `ports` | TCP ports its processes listen on (LISTEN), ascending; refreshed about every 3 s |
| `exited?` | The shell ended (`exit`, Ctrl-D). Opening its PTY starts a fresh shell (`exited` cleared) |
| `lastExit?` | `LastExit` with `what: "shell"`: the shell's exit (`code`), or `reason: "recovery"` when ccx recreated a window tmux had lost (what ran there stopped). Compare `at` with what you already showed |

The shell is the user's login shell (`$SHELL -l`) with `CCX_TERMINAL_ID` set and **no** `CCX_THREAD_ID` and no ccx
`claude` shim: it is a plain terminal (a `claude` typed there is an outside session, offered for "Move into ccx" as
usual). Terminals survive app quits and daemon restarts (tmux keeps them); after a reboot or a lost tmux server the
daemon recreates each window as a fresh shell in the same folder and lists it in `RecoveryInfo.terminals`
(`RecoveryTerminal {terminalId, threadId, title, command?}`).

`Thread.ports` (new, optional): the ports of the thread's main terminal plus those of its child terminals, for the
sidebar chip ("⚡ 5173"). Absent = none. Changes arrive as `thread.updated`. Only the user's processes count: a
claude process (recognised by its binary: `claude`, its version as the process name, `node …/cli.js`) and every
process below it (its IDE / MCP bridge listener, MCP servers it spawned) are left out, in the main pane and in child
terminals, so a plain Claude thread has no port.

### Routes

| Route | Body → answer | Events |
|---|---|---|
| `GET /v1/threads/:id/terminals` | → `ListTerminalsResponse {threadId, terminals}` (oldest first) | |
| `POST /v1/threads/:id/terminals` | `CreateTerminalRequest {title?, cwd?}` (body optional) → **201** `TerminalResponse {terminal}`. `cwd`: a lane id (`lane_…`) of the thread's project or an absolute folder inside the thread's folder (else **400**). Unmanaged threads: **409**. The shell starts at once | `terminal.created` |
| `PATCH /v1/terminals/:id` | `UpdateTerminalRequest {title}` → `TerminalResponse` (stops the automatic title) | `terminal.updated` |
| `DELETE /v1/terminals/:id` | → `DeleteTerminalResponse {terminalId, threadId, stopped: DeleteTerminalPlan}`: the window is killed, what ran in it stops | `terminal.deleted` |
| `WS /v1/terminals/:id/pty` | the PTY bridge, same query (`cols`, `rows`, `role`) and frames as `WS /v1/threads/:id/pty` (`threadId` in frames = the terminal id; `size-control` routes take the terminal id too). A dead shell is restarted, a missing window recreated before attaching | `terminal.updated` |

`StateSnapshot.terminals` (new, optional): every thread's terminals. Events: `terminal.created` / `terminal.updated`
`{terminal}`, `terminal.deleted` `{terminalId, threadId}`. `terminal.updated` also fires when the monitor sees a new
foreground job, title, port set, or an exit.

### Deleting a thread or project

`ThreadDeletePreview.terminals` and `DeleteThreadResponse.terminals` (new, optional): `DeleteTerminalPlan
{terminalId, title, running, command?, ports}` per child terminal; show running ones as "stops `pnpm dev` (port
5173)". Deleting the thread kills them (before its worktree is removed) and publishes `terminal.deleted` for each.
Project previews list them per thread; a project delete closes them the same way. Store migration v15.

### Automatic size control (every PTY: threads, lanes, child terminals)

A window nobody sizes would stay at tmux's 80×24. So while **no primary** is attached to a window, a viewer showing
it (the newest) gets size control automatically: its `ready` frame already says `role: "primary"` (or a `role` frame
when it was attached before), and the window takes its size. When a primary attaches (the Mac), it takes size control
back: the phone gets `{"type": "role", "role": "viewer"}` and the window takes the Mac's size. When the last primary
leaves, the phone gets `role: "primary"` again. An explicit hand-over (`POST …/size-control`) is never undone
automatically: a Mac terminal that attaches later gets `role: "viewer"` in its `ready` frame and can take over. Clients:
always follow `role` frames; a phone that is primary should send its real size in `resize`.

A PTY ends with its window (delete, moving a worktree): the socket closes, it never shows another window. `size-control`
lists a dead connection until its socket times out: to give the size back, choose from `clients` at that moment.

### Client checklist (Child terminals)

- **Swift exhaustive switches**: `EventType` gained `.terminalCreated`, `.terminalUpdated`, `.terminalDeleted`
  (`apps/ios/Ccx/Data/DaemonClient.swift` will not compile until it handles them). The merged `EventPayload` gained
  `terminal` and `terminalID`.
- New types: `AuxTerminal` (not `Terminal`: SwiftTerm has one), `ListTerminalsResponse`, `CreateTerminalRequest`,
  `UpdateTerminalRequest`, `TerminalResponse`, `DeleteTerminalResponse`, `DeleteTerminalPlan`, `RecoveryTerminal`.
  Changed: `Thread.ports` (memberwise initializer gained `ports:`), `StateSnapshot.terminals`,
  `RecoveryInfo.terminals`, `ThreadDeletePreview.terminals`, `DeleteThreadResponse.terminals` (initializers changed;
  `nil` is fine).
- Routes (`ROUTES`): `threadTerminals`, `createTerminal`, `updateTerminal`, `deleteTerminal`, `terminalPty`.
- A phone that opens a PTY as `viewer` may be made primary at once (`ready.role`): do not assume viewer.

---

## 12. needs_input that no hook ends: Esc, expired requests (`Thread.pendingInput`)

Capability `thread.pendingInput`. Two ways out of a dialog send no hook: Esc / "No" on Claude's permission dialog
interrupts the turn (no Stop, no PostToolUse; the permission hook may keep waiting), and a permission request expires
(580 s) or its hook stops waiting while the dialog is still on screen. Before, the thread stayed `needs_input` with
nothing to answer and `POST …/prompt` answered 409.

Now, while a thread is `needs_input` (and for 30 s after one of its permission requests was cancelled or expired),
the daemon captures its pane every 2 s and classifies it:

| Screen | Result |
|---|---|
| Claude at its `❯` prompt in two consecutive samples | a request still `pending` is cancelled (`decidedBy: terminal`), status `idle`: prompts are accepted |
| busy (`esc to interrupt`) in two samples, nothing pending | status `working` |
| a dialog, nothing pending (expired / hook gone / no request at all) | stays `needs_input` with `pendingInput` |
| a dialog with a pending request | the card is answerable; no `pendingInput` |

`Thread.pendingInput` (new, optional) — `PendingInput {kind: "terminal", text, toolName?, since}`: say "Answer it in
the terminal" with `text` (the expired request's summary, `Bash: pnpm db:migrate --env stg`, else the dialog's
question) instead of Allow / Deny. Arrives as `thread.updated`; cleared when the thread leaves `needs_input` or a
new request (an answerable card) comes. Store migration v16.

Client checklist: new types `PendingInput`, `PendingInputKind` (Swift `Thread(…)` memberwise initializer gained
`pendingInput:`, `nil` is fine). Show the terminal note on a `needs_input` row/card when `pendingInput` is set and the
thread has no pending permission.

---

## Prompts while Claude works

Capability `thread.interrupt`. An older daemon answers 400 to `whileWorking` (unknown property) and 404 to the route.

### `POST /v1/threads/:id/prompt` — `PromptRequest.whileWorking` (new, optional)

| `whileWorking` | While Claude works |
|---|---|
| absent | 409 `conflict` ("… is working; prompts are accepted when idle"), as before |
| `"queue"` | Claude Code queues the prompt and reads it at its next step, or when the turn ends |
| `"interrupt"` | the turn is stopped (Esc) once the prompt is in the queue, and Claude reads it now |

It changes nothing when Claude is idle. An open dialog, a pending permission and the trust question still answer 409.
Send it only when the thread works, so that older daemons keep taking prompts; when
a thread that looked idle answers 409 "is working", send once more with it.

A panel or picker that a slash command left open (`/cost`, `/model`, `/status`, `/help`, `/config` and the like) no
longer refuses a prompt: it is closed with Esc first. `…/interrupt` closes one too, also when Claude is idle. Everything
else that covers the input box still answers 409, and the message names it: a permission, a question, a plan, the trust
question, `/login`, `/add-dir`, a panel's own sub-page, and any panel the daemon does not know.

Text somebody left in the terminal's input box no longer refuses a prompt (with or without `whileWorking`): it goes to
Claude Code's own stash (ctrl+s) first, and Claude Code puts it back in the box as soon as the prompt is sent. Still 409,
with the first 60 characters of the text in the message: when another draft is stashed already (it would be replaced),
when Claude Code has no stash, and with `submit: false`.

`PromptResponse.delivery` gained `"queued"`: the prompt waits in Claude Code's queue. `"interrupt"` answers
`"submitted"`, or `"queued"` when the prompt was not seen in the queue: then nothing was stopped.

Show a queued prompt as waiting until a `user` message with its text arrives in `transcript.appended`; the daemon
keeps no list of them. Drop what is left a few seconds after the turn ended (it was taken back in the terminal).

### `POST /v1/threads/:id/interrupt` (new, no body) → `{"ok": true}`

Stops the turn: one Esc in the thread's terminal. 200 also when nothing runs; 409 while a dialog, a permission or the
trust question is open, because Esc would answer it. Text in the input box stays. Prompts queued meanwhile are read at
once, so this is also "send the queue now".

### Statuses after an interruption

Claude Code sends no `Stop` hook for an interrupted turn, so the daemon reads the screen: within about a second the
thread is `idle`, or still `working` when it went on with a queued prompt. That holds for Esc in the terminal too. The
same check settles a turn that ended with an API error, and turns that began or ended while the daemon was not running
(within a few seconds of its start); Claude killed in a terminal tab makes it `idle` too. After an interruption the
transcript gets a `user` message starting with `[Request interrupted by user`: show it as a note ("Stopped"), not as
something the user said.

## Model and effort

Capability `thread.model`. Models of Claude Code only.

**What a thread uses now** is in its statusline (`StateSnapshot.statuslines`, `statusline` event): `model` (name), and new
`modelId` (`claude-opus-5-6`) and `effort` (`low` … `max`). Each is absent until Claude Code reports it.

### `GET /v1/models` (new)

What Claude Code offers this account, in the order of its own picker. Claude Code is asked for it (about half a second,
kept for ten minutes, nothing is sent to a model). 503 when it does not say.

```json
{"models": [
  {"id": "default", "name": "Default (recommended)", "description": "Use the default model (currently Opus 5.6) · …",
   "modelId": "claude-opus-5-6", "efforts": ["low", "medium", "high", "xhigh", "max"]},
  {"id": "sonnet", "name": "Sonnet", "description": "Sonnet 5.6 · Most efficient for simpler tasks · …",
   "modelId": "claude-sonnet-5-6", "efforts": ["low", "medium", "high", "xhigh", "max"]}]}
```

`default` and another entry can have the same `modelId`: mark one of them as current, not both.

### `POST /v1/threads/:id/model` (new) — `SetModelRequest`

`{"model": "sonnet", "effort": "high"}`, or one of the two. It takes about half a second, while Claude is idle or in a
turn (the turn goes on). It holds for this session only: the user's default for new sessions does not change (typing
`/model sonnet` or `/effort high` in Claude Code does change it). After Claude Code is started again for the thread the
model stays, but the effort is the default one again. It never shows as a message of the user; the transcript has a
`local_command` for it. The new values arrive with the next `statusline` event.

When the conversation is cached for the model in use, Claude Code asks first, because the next reply reads all of it
again. Then nothing is changed and the answer says why:

```json
{"applied": false, "confirm": "Your next response will be slower and use more tokens. This conversation is cached …"}
```

Show the text, and send the same request with `"confirm": true` to switch. Otherwise the answer is `{"applied": true}`.

Errors: 400 for a model or effort that is not offered; 409 as for a prompt (a permission, question or trust question is
open), when Claude does not run in the thread (open it first), and when Claude Code's picker did not do what was asked:
then it is closed. A draft in the terminal's input box and an open panel are no obstacle, as for a prompt.

## Smaller answers for other devices

- Over Tailscale, JSON answers of 1.4 KB and more are gzipped when the request says `Accept-Encoding: gzip` (URLSession
  does, and unpacks them itself). Loopback is unchanged.
- Take `GET /v1/state` first, then `WS /v1/events?since=<state.seq>`: the events in between are replayed and the state is
  not sent a second time as a `snapshot` event.
- A client may say which transcripts it shows, on the events socket: `{"watch":[{"threadId":"thr_…","agentId":"…"}]}` (no
  `agentId`: the thread's own; at most 64, each message replaces the one before). Of every other transcript its
  `transcript.appended` events then carry only `user` and `assistant_text` messages and `omitted: true`; the rest is on the
  transcript route. Send it before you fetch the page, and fetch the page again when an `omitted` event comes for a
  transcript you show. Clients that never send it get everything, as before.
- Of the conversation a fork copies into its new transcript at its first turn only the last 50 messages are streamed. After
  them and the new ones every client gets one `transcript.appended` with no messages and `omitted: true`, and fetches the
  newest page when it shows that chat.

## Client checklist

- Swift: `Statusline(…)` has two new arguments, `effort:` and `modelID:`.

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
- Routes (`ROUTES` in `packages/protocol/src/routes.ts`): `updateProject`, `deleteProject`, `takeoverThread`,
  `folderAccess`.
- `Thread.ownsWorktree`, `Thread.ownsBranch` (§1): show "the worktree and branch are removed" only when set.
- Take over: `TakeoverRequest` (required body), `ProcessIdentity`, `OpenElsewhere.processes` (§4).
  **Dec 15:** `ProcessIdentity.sessionId` (Swift `sessionID: String?`): send `openElsewhere.processes` back
  unchanged, with it; the daemon answers 400 without it. Handle 503 `unavailable` from take over (folder access).
- `Thread.forkedFromSessionId` (§7, informational).
- Swift: the generated memberwise initializers changed: `ProcessIdentity(pid:sessionID:started:)` and
  `Thread(…, forkedFromSessionID:, forkedFromThreadID:, …)`; code that builds these values (mocks, previews, tests)
  must pass the new argument (`nil` is fine).
- `UpdateThreadRequest.parentThreadId`: the generated Swift struct has `String?`, whose synthesized encoder
  omits nil, so "top level" needs a hand-written body `{"parentThreadId": null}` (same as `statusNote: null`);
  `Thread.forkedFromThreadId`, `Thread.userDetached` (§7).
- New types `FolderAccess`, `FolderAccessKind`, `FolderAccessStatus`, `FolderAccessResponse`;
  `HealthResponse.folderAccess` (§6).

### Client checklist (QA round)

- **Swift exhaustive switches**: `EventType` gained `.pairingRequested`, `.pairingResolved`, `.deviceRevoked`,
  `.recovery`; `PtyServerMessageType` gained `.role`. The merged `EventPayload` gained `claim`, `device`, `deviceID`
  and `recovery`.
- New types: `Device`, `PairingClaim`, `PairingClaimStatus`, `PairingPeer` (`device.schema.json`), `PairingOffer`,
  `PairingPayload`, `PairingReachability`, `PairingTailscale`, `PairingHost`, `PairingProblem(Code)`,
  `PairingClaimRequest/Response`, `PairingPollRequest/Response`, `PairingPendingResponse`, `PairingDecisionResponse`,
  `ListDevicesResponse`; `AdoptWriter`, `AdoptCheckResponse`, `AdoptRequest`, `OutsideSessionsSettings/Request/Change`;
  `PtyRole`, `TerminalClient`, `SizeControlRequest/Response`; `DeleteProcess`, `DeleteWorktreePlan`,
  `DeleteBranchPlan`, `ThreadDeletePreview`, `ProjectDeletePreview`; `HistoryMatch`, `HistoryRange`,
  `HistorySearchResponse`, `ScrollRequest`, `ScrollPosition`; `LastExit`, `TitleSource`; `RecoveryInfo`,
  `RecoveryStopped`, `RecoveryResumable`, `RecoveryProcess`; `Prerequisite`, `Prerequisites`, `Readiness`,
  `PrerequisitesResponse`.
- Changed shapes: `Thread` gained `titleSource`, `lastExit`, `resumable`, `canFork`; `Session.hasMessages`;
  `StateSnapshot.recovery`; `HealthResponse.fingerprint`, `.prerequisites`, `.ready`; `PtyServerMessage.clientId`,
  `.role`; `DeleteThreadResponse.worktree/.branch/.stopped`. **`DeleteProjectResponse.repoPath` and `.keptPaths` are
  required** (Swift: non-optional members; the app always talks to its bundled daemon). Generated memberwise
  initializers changed (`Thread(…)`, `Session(…)`, `HealthResponse(…)`, `PtyServerMessage(…)`): mocks and previews
  pass the new arguments (`nil` is fine for optionals).
- Routes (`ROUTES`): `pairingOffer`, `pairingCancel`, `pairingClaim`, `pairingPoll`, `pairingPending`,
  `pairingApprove`, `pairingDeny`, `devices`, `revokeDevice`, `adoptCheck`, `outsideSessions`, `setOutsideSessions`
  (PUT), `sizeControl`, `giveSizeControl`, `threadDeletePreview`, `projectDeletePreview`, `history`,
  `scrollPosition`, `scroll`, `prerequisites`. `PTY_PARAMS.role`, `HISTORY_PARAMS`.
- iOS: pair with the QR code (§Q1) and keep the device token in the Keychain; terminals open as `viewer` (§Q3).
  `pairingClaim` / `pairingPoll` are the only requests sent without `Authorization`.
- macOS: "Pair iPhone" (offer + pending confirmations + devices list), outside-session integration switch with
  consent (§Q2b), Move into ccx confirmation from `GET …/adopt` (§Q2), delete sheets from the previews with a receipt
  of `keptPaths` (§Q4), ⌘F over `…/history` with Jump to Live (§Q5), banners from `lastExit` / `resumable` and Fork
  hidden unless `canFork` (§Q6), a recovery notice from the `recovery` event (§Q7), onboarding checks from
  `health.ready` / `prerequisites` with Recheck (§Q9).


## Answers to a question (capability `permission.answers`)

`POST /v1/permissions/:id` takes `answers` when it allows an `AskUserQuestion` request: an object from the text of each
question to its answer, which is the label of the chosen option, several joined with `, `, or words of one's own (up to
4000 characters each).

```json
{ "decision": "allow", "threadId": "thr_…", "inputDigest": "…", "answers": { "Which database?": "Postgres" } }
```

- Every question of the request needs an answer. A missing one, one for a question that was not asked, `answers` for any
  other tool or with `deny`, and an input too long for the hook (60 KiB with the answers) are a 400, and the request stays
  open.
- Allowing `AskUserQuestion` **without** `answers` is now a 400: it settled the request while Claude went on waiting in
  the terminal.
- A daemon without the capability refuses the field (`unknown property "answers"`), and nothing changes there.
- Fixed with it: allowing `ExitPlanMode` had no effect in Claude Code. The plan is now approved.
- A request answered in the terminal is now `cancelled` as soon as the transcript has the result of its call, for every
  tool. Before, only Bash and agents had that; an edit or a question stayed `pending` until Claude's next command or the
  end of its turn.

## Permission prompts (capability `settings.claude`)

`GET /v1/settings/claude` and `PUT /v1/settings/claude` read and replace how ccx starts Claude Code:

```json
{ "skipPermissions": true, "skipLastChecks": false }
```

- `skipPermissions`: `--dangerously-skip-permissions`. `skipLastChecks`: also
  `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1`; without `skipPermissions` or `offerBypass` it is stored and answered as `false`.
- `offerBypass` (since 0.2.21, on by default; a daemon that knows it always answers it, and a `PUT` without it leaves it as it is):
  `--allow-dangerously-skip-permissions`, so ⇧Tab can switch one session to `bypassPermissions`. Passed only when the user's
  settings have `skipDangerousModePermissionPrompt` and nothing sets `disableBypassPermissionsMode`. The claude shim of
  terminal threads passes it too.
- Claude Code ignores that variable for `rm` where a PermissionRequest hook is installed. With `skipLastChecks` the daemon
  answers `allow` itself, at once and without a card, for any `Bash` command it still asks about (until 0.2.17 only
  one that runs `rm` or `rmdir`) in a thread whose mode is `bypassPermissions`, also one that runs already
  or was typed in a terminal. Not when a settings file has an `ask` rule for commands. That a PreToolUse hook of
  the user's own answered "ask" cannot be told from the request, so such a hook has to deny.
- `PUT` works only on the Mac itself with the main token (403 for a paired device and on the Tailscale listener).
- Used from the next start of a thread's claude on: new threads, forks, resumes. Terminal threads are not changed.

## Pasted prompts

- The text of a `user` message no longer has the `<pasted_content id="…">` tags Claude Code puts around a paste of several
  lines or a long one, and neither has a thread's title made from it.

## Terminals of no project, and moving terminals (capability `terminals.home`)

- `POST /v1/threads { "home": true, "kind": "terminal" }` instead of `projectId` or `repoPath`: a shell in the home folder.
  Its project is one with `home: true`, named "Terminals" and made on first use (`project.created`). When the home folder
  is a project already, that one is used.
- Clients show it apart from the user's projects, and only while it has threads. The daemon scans nothing in the home
  folder, and sessions outside ccx are never listed there.
- `PATCH /v1/threads/:id { "projectId": "prj_…" | null }` moves a terminal to another project, or out of every project
  (`null`). With `groupId`: into that group of the new project; otherwise it is ungrouped. The shell goes on in the folder
  it is in. 409 for any other kind of thread, a thread with its own worktree, and one with threads below it.

## Attaching a terminal without starting what ended

- `WS …/pty?open=false` only attaches: a thread whose Claude or shell ended is not started again, and its last screen
  stays readable. `POST /v1/threads/:id/open` starts it, and the attached terminal shows it. An older daemon ignores the
  parameter and starts it as before.

## Turns that an API error or a usage limit ended (`Thread.unread.failed`)

- Such a turn gets no `Stop` from Claude Code. The daemon now marks its thread unread too, with `unread.failed: true` and
  the error's last line as `unread.text` ("You've hit your limit · resets 3pm"). It learns of it from Claude Code's
  `StopFailure` hook (threads Undercut launched, Claude Code 2.1.152 or newer), and otherwise from the `api_error` line
  of the transcript once the screen shows Claude at its prompt. An error Claude Code tries again after, and a turn the
  user stopped, are not marked.
- Clients say "stopped", never "done": for a usage limit "Usage limit reached" with the reset time when the text has
  one, else the error's own words. `failed` is optional: an older daemon leaves such a turn unmarked, and an older
  client shows the text as a finished turn's.

## An older copy of the app no longer replaces a newer service (`builtAt`)

- `GET /v1/health` and `ccxd version --json` report `builtAt`: when the binary was built (epoch ms). Absent from source
  and on older daemons.
- The Mac app runs `ccxd setup` by itself only when the running daemon is older than the one it ships, or of the same
  build time. A daemon with a higher version, or with the same version and a later `builtAt`, is used as it is; a notice
  offers "Replace". The times are compared only when both are known: a running daemon that does not say when it was
  built counts as older, as before.

## A device on another Tailscale account (`peer_forbidden`)

- The remote listener refuses a device whose Tailscale login is not the Mac's own (nor one in `CCX_TAILSCALE_LOGINS`)
  with 403 and the error code `peer_forbidden`, before any route. A phone can say "signed in to Tailscale with a
  different account" instead of "That code didn't match". An older daemon sends `forbidden`; an older iPhone app, which
  cannot decode the new code, treats it as any 403, as before.

## Threads of another agent (capability `agents.codex`)

- `Thread.agent` and `Session.agent` name the coding agent (`codex`). Absent means Claude Code. They are plain strings:
  show an agent you do not know by its id.
- `StateSnapshot.availableAgents` and `GET /v1/agents` list the agents this Mac knows: `ready`, and if not the `reason` as a
  sentence. (`StateSnapshot.agents` is, as before, the list of subagents.)
- `features` says what an agent's threads can do. Hide what is missing, and ask for the feature, never for the id.
- `POST /v1/threads { "agent": "codex" }` starts one. Leave the key out for Claude: older daemons refuse it.
- `Statusline.agentLimits` holds the usage windows of the other agent, named by their length in minutes. They never appear
  in `limit5hPct` and `limit7dPct`, which are the Claude account's.
- Fields that say `claude` for the process in the tab (`lastExit.what`, `claudeRunning`, `icon.setBy`, …) keep that value and
  mean the thread's agent.
- `GET /v1/models?threadId=` lists the models of that thread's agent, and `POST /v1/threads/:id/model` takes one of them; 409
  while a Codex thread is not running.
- What Codex asks comes as a `PermissionRequest` with the tool names of Claude Code: `Bash`, `Edit`, `Write`,
  `mcp__<server>__<tool>`, `AskUserQuestion`, `ExitPlanMode`. New is `Patch`, a change to several files: each other key of
  `toolInput` but `description` is a file, its value the diff. `expiresAt` is a day away, not ten minutes.
- A fork of a Codex thread has no `pendingSessionId`.
- Older apps show such a thread as an ordinary one that says "Claude".

## Handoff (capability `thread.handoff`)

- `GET /v1/threads/:id/handoff?to=codex` answers the text that would be sent, to which company, how many secrets were
  removed, and warnings. It changes nothing. Show the text before you ask.
- `POST /v1/threads/:id/handoff { "to", "digest", "note"?, "stopWork"? }` stops the agent and starts the other one in the same
  tab. `digest` is the preview's. A repeated call for a thread that is already there gets the same answer.
- `Thread.handoff.state` goes from `starting` to `done` or `failed`. `POST …/handoff/undo` goes back to the agent and the
  session before it. No session is ever deleted: the earlier conversation is `GET …/transcript?sessionId=` with
  `handoff.sessionId`, and `Session.handoffFrom` says where the divider goes.
- For the user only: an agent's own tools get 403.
- With the warning `working` send `stopWork: true`. Then what the agent writes after the preview does not matter; only a
  conversation that is another one now is a 409. Without it any new message is.
- A failed start brings the first agent back and answers 409. `failed` in `Thread.handoff` comes later: the other agent
  ended before it had the text, or the daemon was restarted before that; `error` says which, `Thread.agent` who has it.
  While that is the other agent, prompts get a 409: offer the handoff again, or undo.
- Requests with `X-Ccx-Thread-Id` (ccx's own tools) or `X-Ccx-Agent` (the `ccx` command in an agent's shell) reach threads of
  that agent only: else 403, and in `GET /v1/state` such threads have no title, note or session.

## What a thread waits for (capability `thread.waits`)

- With `reportBack: true` a thread hears what the thread it asked said last. These reports now come in **one** message, when
  none of the asked threads works any more, no longer one message for each. It still starts with "Report from Undercut, not
  from the user" and has a section `## "Title" (id thr_…)` for each thread that stopped.
- 10 minutes after the first one stopped, what is ready is sent. Above the sections the message names the threads that still
  work; their reports come later, again together. A thread in `needs_input` holds nobody up and is named too.
- While the asking thread is in a turn, the message is held until 30 seconds after its latest request (10 minutes at most).
- `StateSnapshot.waits` lists the threads that wait for such reports, and `thread.waits` brings one thread's full list when it
  changed. `asked` is empty when it waits for none any more; then the snapshot does not list it.

```json
{"type": "thread.waits", "threadId": "thr_…", "payload": {"threadId": "thr_…", "asked": [
 {"threadId": "thr_…", "title": "Invoice export", "state": "working"},
 {"threadId": "thr_…", "title": "Totals", "state": "stopped"}]}}
```

- `state`: `working` (also: not begun yet), `needs_user` (waits for the user's permission or answer), `stopped` (its report
  is ready). The oldest request comes first.
- `title` is the asked thread's title, or the last one it had before it was deleted or given to another agent.
- Older clients skip the event. Older daemons send neither, and one message for each thread that stops.
- `held: true` (here and in `StateSnapshot.waits`): the report is ready and waits for unsent text in the asking thread's terminal,
  or a dialog there, to go away. Reports no longer stash that text.
- A section gives the end of the last message (600 characters). A thread whose newest page the asker has read since it
  stopped (`GET …/transcript` with its `X-Ccx-Thread-Id`) is not reported.
- Swift: `EventType.threadWaits`; the memberwise initializers of `EventPayload` and `StateSnapshot` gained `asked:` and `waits:`.

## Agents of a workflow, and threads Claude starts

- `Agent.workflow` `{id, name?, phase?}`: the workflow run an agent belongs to. `Agent.doing`: its last step in a few words, at
  most every 2 seconds, in `agent.updated`.
- A thread that another thread's Claude starts has that thread as `parentThreadId` when both are in one project.
  `CreateThreadRequest.topLevel: true` keeps it at the top level. `spawnedBy` is unchanged.
- The database is at version 22; an older daemon does not open it.
- Swift: the memberwise initializers of `Agent` and `ThreadWaits` gained `doing:`, `workflow:` and `held:`.

## Usage page (capability `usage`)

- `GET /v1/usage?range=24h|7d|30d|90d[&agent=claude|codex][&refresh=true]` → `UsageSummary`: cost (an estimate at list prices), tokens
  by kind, by agent, model, thread and hour or day. From the histories the agents keep on the Mac, whatever app started them. It
  answers at once with what is counted; while `scanning`, ask again about once a second. History is looked at again when the last look
  is older than a minute. Models without a known price are in `unpriced`.
- `GET /v1/usage/limits[?refresh=true]` → `UsageLimits`: accounts and their windows, asked of `claude` and `codex` themselves (kept for
  a minute). `email` only on the Mac itself, never on the Tailscale listener.
- Counts are in `$CCX_HOME/usage.db` (figures, model names and session ids only). Deleting it makes the next look read everything again.
