# Daemon architecture (M2 foundation)

Status: M2 foundation integrated (`ccx daemon` runs end to end). Contracts live in `apps/daemon/src/interfaces.ts`
and `packages/protocol/schema/`. Parts that depend on the M0 PoC (`docs/adr/0001-poc.md`, still *Proposed*) are
marked `TODO(M0)` and stay minimal until the ADR is accepted.

## Module map

```
packages/protocol/
  schema/*.schema.json      JSON Schema 2020-12. Source of truth for every wire type (SPEC §3, §4.7)
  scripts/gen.ts            quicktype codegen: `bun run gen` / `bun run gen:check`
  src/generated/types.ts    generated TS (entities, Event union, API bodies). Do not edit
  swift/Protocol.swift      generated Swift Codable structs. Do not edit
  src/routes.ts             ROUTES table, RouteBodies type map, DEFAULT_PORT, auth constants

apps/daemon/src/
  interfaces.ts             Store, TmuxAdapter, WorktreeManager, EventBus, Clock, IdProvider,
                            ThreadService, HookIngest, PermissionBroker, Recovery, TranscriptTailer
  clock.ts  ids.ts          systemClock / ManualClock; monotonic ULID ids (prj_/thr_/prm_)
  errors.ts                 CcxError(code) -> HTTP status + ErrorResponse
  config/                   CCX_HOME paths, port, token file, bind addresses           [implemented]
  events/                   InMemoryEventBus (seq, ts, sync fan-out, replay buffer)    [implemented]
  server/                   Bun.serve HTTP + WS (one per bind address), router, ajv validation  [implemented]
  store/                    bun:sqlite Store, migrations, fork-tree helpers            [implemented]
  tmux/                     TmuxAdapter over the tmux CLI (argv only, /bin/sh exec wrapper)  [implemented]
  git/                      WorktreeManager over git worktree                          [implemented]
  threads/                  DaemonThreadService (service.ts), launch argv/env, KeyedLock  [implemented]
  hooks/                    HookIngest: status mapping + SessionStart → activeSessionId  [partial, TODO(M0)]
  recovery/                 start-up reconcile: dormant windows, no claude launched    [implemented, TODO(M0)]
  daemon.ts                 wiring: config → store → tmux/git → ThreadService → server → recovery
  cli/                      `ccx` (daemon, project, thread, watch, token)              [implemented]
  testing/                  test helpers (private tmux socket, fake claude, temp dirs)
apps/daemon/test/
  setup.ts                  bun test preload that isolates every run (see Testing)
  fixtures/fake-claude      stand-in for `claude`
```

Dependency rule: modules depend on `interfaces.ts`, `errors.ts` and `@ccx/protocol` only, never on each other's
implementations (threads/ and recovery/ also use the git path helpers and `SqliteStore.activateSession`).
Wiring happens in one place: `daemon.ts` (`startDaemon`), run by `ccx daemon` (`cli/daemon.ts`).

## Runtime layout

| Thing | Value |
|---|---|
| State dir | `$CCX_HOME` (default `$HOME/.ccx`, mode 0700) |
| Token | `$CCX_HOME/token`, 32 random bytes base64url, mode 0600, created on first run |
| Database | `$CCX_HOME/ccx.db` |
| Worktrees | `<repo>/../.ccx-worktrees/<repo-name>/<title-slug>-<6 id chars>` on branch `ccx/<same slug>`; `CCX_WORKTREE_ROOT=/abs` gives `<root>/<repo-name>/<slug>` |
| Stop exports | `$CCX_HOME/exports/<threadId>/<ts>.md` |
| Port | `CCX_PORT`, default 47800 |
| Bind | `127.0.0.1` and the Tailscale IPv4 (100.64.0.0/10, from interfaces, else `tailscale ip -4`). Never `0.0.0.0` or `::`. `CCX_TAILSCALE=off` gives localhost only |
| tmux | session `ccx` on the default server (`tmux attach -t ccx`), one window per thread named by thread id. `CCX_TMUX_SOCKET` selects a private server (`tmux -L`) |
| claude | `CCX_CLAUDE_BIN` (default `claude`), env `CCX_THREAD_ID`, `CCX_DAEMON_URL` (always loopback), `CCX_HOME`. The token is never placed in the env. Hooks read it from `$CCX_HOME/token` |

## Data flow

```
claude TUI (tmux window = thread id)
  ├─ hooks / statusline relay ──POST /v1/hooks (bearer)──▶ HookIngest ─┐
  └─ ~/.claude/projects/**.jsonl ──▶ TranscriptTailer (TODO M0) ───────┤
                                                                       ▼
CLI / desktop / iOS ──HTTP (bearer)──▶ server ──▶ ThreadService ──▶ Store (SQLite)
                                                    │   ├─▶ TmuxAdapter (windows, paste prompts)
                                                    │   └─▶ WorktreeManager (git worktree)
                                                    ▼
                                                 EventBus ──▶ WS /v1/events ──▶ apps, `ccx watch`
```

- Every state change goes through ThreadService (or HookIngest). It writes the Store and then publishes one
  event on the bus. The server never writes the Store directly.
- Events carry a monotonic `seq` (per daemon process) and `ts`. On WS connect the server sends a `snapshot`
  event (`seq = bus.lastSeq`) unless `?since=<seq>` can be served from the bus replay buffer
  (`EventBus.since`). `snapshot` is never published on the bus.
- Auth: `Authorization: Bearer <token>` on every route, including the WS upgrade and hook ingest.
  WebSocket clients that cannot set headers may offer the subprotocol `ccx.bearer.<token>`.
  Tokens in query strings are rejected. Comparison is constant time (`server/auth.ts`).

## Protocol

- Timestamps are Unix epoch milliseconds (integers) everywhere.
- Optional fields are omitted rather than set to `null`.
- Event types: `project.created`, `project.updated`, `thread.created`, `thread.updated`, `thread.deleted`,
  `thread.status`, `session.started`, `agent.started`, `agent.ended`, `statusline`, `permission.requested`,
  `permission.resolved`, `snapshot`. TS gets a real discriminated union (`Event`, `EventOf<T>`,
  `EventPayload<T>`, `EVENT_TYPES`). Swift gets one merged `Event` struct (switch on `type` and read the
  matching optional field of `EventPayload`), because quicktype cannot emit unions of object types.
- Routes (`ROUTES` in `packages/protocol/src/routes.ts`): `GET /v1/health`, `GET /v1/state`, `WS /v1/events`,
  `POST /v1/projects` (201 new / 200 existing; `ccx project add`), `POST /v1/threads`,
  `PATCH /v1/threads/:id` (`{title?, statusNote?}`, null clears the note; MCP `rename_thread` / `set_status_note`),
  `POST /v1/threads/:id/open` (start claude in a dormant/exited window), `POST /v1/threads/:id/prompt`,
  `POST /v1/threads/:id/fork`, `DELETE /v1/threads/:id[?force=true]`, `POST /v1/permissions/:id` (501 until M0),
  `POST /v1/hooks` (+ raw shortcuts `POST /v1/hooks/<HookEventName>` and `POST /v1/statusline` with `X-Ccx-Thread-Id`).
- Delete semantics: without `force`, an unmerged branch **or a dirty worktree** returns 409 `branch_unmerged`
  and nothing is deleted. The client confirms by retrying with `force=true`. A worktree or branch shared with
  another thread (a fork without its own worktree) or the repo itself (`worktree: false`) is never removed.
  Child forks of a deleted thread are kept and become top-level (`thread.updated` is published for each).
- Initial prompts (`POST /v1/threads`, fork, and a prompt to a dormant thread) are passed as claude's positional
  argument (≤ 8 KiB, tmux message limit), so nothing is typed into a TUI that may still show a dialog. Prompts to a
  running claude use bracketed paste + Enter (TODO(M0): ADR 0001 §3.8 gating).
- Additions beyond SPEC §3 (raised for review): `Thread.pinned` (SPEC §4.6 eager resume for pinned threads),
  `Thread.statusNote` (MCP `set_status_note`), `Statusline.updatedAt`, `Session.source = "unknown"`
  for unrecognised SessionStart sources (and `"fork"`, ADR 0001 D9), and `project.*` events.

## Recovery (SPEC §4.6)

On start `startDaemon` binds the server, then runs `recovery/reconcile.ts`: `tmux.ensureSession()`; every thread
without a window gets a **dormant** window (`/bin/sh` prints a note and `exec sleep`, claude is not started);
threads that were `working`/`needs_input` become `idle`; running agents of those threads become `interrupted`;
pinned threads are opened at once; windows with no thread are reported, never killed. A dormant window is
recognised after another daemon restart by `pane_current_command == sleep`. `POST /v1/threads/:id/open`
(`ccx thread open`) or a prompt runs `claude --resume <activeSessionId>` in it. Stopping the daemon never
touches tmux, so claude keeps running.

## Deferred to after M0 (TODO(M0))

These stay interfaces or stubs until `docs/adr/0001-poc.md` is accepted:

- [ ] Fork session-id preassignment (`--session-id X`, `pendingSessionId`) and its recovery (ADR D4); resume across
      worktrees needs no workaround (ADR D1), so `buildLaunch` keeps the thread's worktree as cwd
- [ ] Fork auto-detection from transcripts (`forkPointMessageUuid`)
- [ ] Remaining hook semantics (`hooks/ingest.ts`): SessionStart source handling (D9), transcript lookup (D2),
      agent rows (D20), Stop exports. Implemented today: status mapping and SessionStart → activeSessionId
- [ ] Prompt injection gating (ADR §3.8) and `/` / `!` policy (Q10) in `ThreadService.sendPrompt`
- [ ] Permission hook name, payload, and blocking allow/deny flow (`PermissionBroker`, `HookEventName.PermissionRequest`)
- [ ] Transcript tailer: file layout, subagent transcripts, normalisation (`TranscriptTailer`)
- [ ] Lazy recovery trigger (ADR §3.9: open-on-select hooks); today a dormant window resumes on
      `POST /v1/threads/:id/open` or a prompt
- [ ] Statusline relay wrapper (`packages/hooks`). Ingest already accepts `hookEvent: "Statusline"`
- [ ] MCP server (`packages/mcp`)

## Testing

`bun test` preloads `apps/daemon/test/setup.ts` (via `bunfig.toml`), which for every run:

- points `CCX_HOME` and `HOME` into a fresh temp dir, so the real `~/.ccx` and `~/.claude` are never touched
- sets `CCX_TMUX_SOCKET=ccx-test-<pid>` and kills that server on exit. Tests never use the default tmux server
  (`testTmuxSocket()` refuses any socket that does not start with `ccx-test-`)
- sets `CCX_CLAUDE_BIN` to `test/fixtures/fake-claude`. The real `claude` is never spawned
- sets `CCX_TAILSCALE=off` and a git identity, and unsets `TMUX`

`apps/daemon/test/e2e.test.ts` runs the M2 acceptance flow against a real daemon (ephemeral port, temp
`CCX_HOME`, private tmux socket, fake claude): 2 projects, 3 threads, 1 fork via the CLI, `ccx watch` sees a hook
status change in < 1 s, delete, then `tmux kill-server` + daemon restart: the tree is intact and windows come back
dormant without launching claude; `ccx thread open` resumes the latest session.

Commands: `bun install`, `bun run gen`, `bun run gen:check`, `bun run typecheck`, `bun run test`, `bun run lint`.
