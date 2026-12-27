# Daemon architecture

Status: M2 integrated. `ccx daemon` runs every track end to end: hook ingest and the permission broker, the
transcript tailer with agent inference and fork detection, the dedicated `tmux -L ccx` server with lazy recovery,
gated prompt injection and the PTY bridge, `ccx install` / `doctor` / `attach`, workspace projects with observed
lanes (ADR 0003). ADR 0001, ADR 0002 and ADR 0003 are **accepted** with the answers in
`docs/adr/DECISIONS-2026-12-13.md` (that file wins over the ADRs; its "later" section is the keep-it-small review:
backend env, view sessions without a status bar, windows ccx did not create, PTY over Tailscale, statusline tolerance). Contracts live
in `apps/daemon/src/interfaces.ts` and `packages/protocol/schema/`. The SPEC wording these decisions change is
listed in `docs/spec-amendments.md`. The decision map below says which module owns each decision.

## Module map

```
packages/protocol/
  schema/*.schema.json      JSON Schema 2020-12. Source of truth for every wire type (SPEC §3, §4.7)
    thread, session, agent, permission-request, statusline, project, lane, state   entities
    transcript.schema.json  normalized TranscriptMessage union (discriminator `kind`)
    event.schema.json       WS Event union (discriminator `type`)
    api.schema.json         request/response bodies, hook output, PTY control frames, ErrorCode
  scripts/gen.ts            quicktype codegen: `bun run gen` / `bun run gen:check` (unions emitted by hand for TS)
  src/generated/types.ts    generated TS (entities, Event + TranscriptMessage unions, API bodies). Do not edit
  swift/Protocol.swift      generated Swift Codable structs (unions merged into one struct). Do not edit
  src/routes.ts             ROUTES, RouteBodies, query/header names, HOOK_EVENT_NAMES, HOOK_REGISTRATIONS,
                            permission timeouts (600/590/580 s), DEFAULT_PORT
  src/canonical.ts          canonicalJson() for PermissionRequest.inputDigest

apps/daemon/src/
  interfaces.ts             every module contract (see "Interfaces" below)
  clock.ts  ids.ts          systemClock / ManualClock; monotonic ULID ids (prj_/thr_/prm_)
  errors.ts                 CcxError(code) -> HTTP status + ErrorResponse
  config/                   CCX_HOME paths, port, token file (+ rotation), bind addresses (C2), Tailscale whois
                            peer check (C15) and serve/funnel refusal (C4)              [implemented]
  events/                   InMemoryEventBus (seq, ts, sync fan-out, replay buffer)    [implemented]
  server/                   Bun.serve HTTP + WS, router, ajv validation, auth, listener classes, startup gate,
                            guards.ts: Host/Origin allowlists (C6), no secrets in URLs (C11), remote auth-failure
                            limit (C14)
  store/                    bun:sqlite Store, migrations (v2 = ADR contract fields)     [implemented]
  tmux/                     TmuxServer on `-L ccx`: windows (marked `@ccx_kind`), lazy placeholders, release, paste;
                            feed.ts: one listing for all periodic jobs, renewed when a pane's process changed;
                            view sessions (status bar off); env.ts: the D27 scrub (session markers + ORCA_* only)
  system/                   processes.ts: process table, command lines, folders and listening ports from the kernel
                            (libSystem through bun:ffi, macOS); `ps` / `lsof` elsewhere or with CCX_NATIVE_PS=0
  git/                      WorktreeManager over git worktree; head.ts: HEAD and refs from their files; watch.ts: git
                            for the periodic scans only when something may have changed
  lanes/                    ADR 0003: child repos of a workspace, `git worktree list` scans, LaneTracker
                            (attribution, lane.conflict, lane shell windows)
  pull-requests/            pull requests of the threads' branches: gh query, remotes, PullRequestTracker
  threads/                  ThreadService, launch argv/env (+ --settings hooks), PaneMonitor (D28),
                            mcp-caps.ts: MCP spawn caps / H3 project rule / H5 prompt audit (0002 D17, C25-C27),
                            activity.ts: working indicator scraped from the pane (thread.activity),
                            terminal.ts: `terminal` threads (login shell + claude shim), elsewhere.ts: sessions
                            open outside ccx (Thread.openElsewhere) and take over
  hooks/                    HookIngest, hook routes, status mapping, UnmanagedSessions, Stop exports
  permissions/              PermissionBroker (long-poll, CAS, expiry, D16/D17), audit.jsonl, push seam
  agents/                   AgentTracker (D19-D21 from hooks and transcripts)
  transcripts/              TranscriptTailer, TranscriptNormalizer, ForkDetector, pipeline, transcript route
  codex/                    threads of Codex: launch, link to its server, history file (see "Codex threads")
  handoff/                  another agent goes on with a thread: the text it gets, the exchange, what a restart does
                            (see "Handoff"); threads/agent-wall.ts: agents reach threads of their own agent only
  pty/                      PtyBridge (Bun terminal spawn of `tmux attach`), PTY WS handler
  recovery/                 start-up reconcile (D29 lazy path; legacy path for plain adapters)
  install/                  `ccx install` / `uninstall` / `doctor`, mcp.json, launch-settings.json; setup.ts: `ccx setup`
                            (zero-command install: binary, hooks, ccx link, LaunchAgent; see docs/api-changes-2026-12.md)
  net/                      (not yet) QR pairing (0002 D11/C23). Tailscale re-detection (C3) is a 30 s poll in
                            daemon.ts → RunningServer.setRemote
  daemon.ts                 wiring and start-up order (see "Start-up and shutdown")
  cli/                      `ccx` (daemon, project, thread, watch, token, attach, ssh-attach, install)
  testing/                  test helpers (private tmux socket, fake claude, temp dirs)
packages/hooks              hook and statusline transport (`ccx-relay`, `ccx-hook`), permission hook, installer
packages/mcp                stdio MCP server (D33)
packages/push               APNs sender (0002 D20)
```

Dependency rule: modules depend on `interfaces.ts`, `errors.ts` and `@ccx/protocol` only, never on each other's
implementations (threads/ and recovery/ also use the git path helpers and `SqliteStore.activateSession`).
Wiring happens in one place: `daemon.ts` (`startDaemon`), run by `ccx daemon` (`cli/daemon.ts`).

## Interfaces (`apps/daemon/src/interfaces.ts`)

| Interface | Owner | Purpose |
|---|---|---|
| `Store` (+ `SessionPatch`, `settlePermission`, filters, lane owners) | store/ | SQLite persistence; one-shot permission CAS; sticky lane attribution (ADR 0003) |
| `TmuxAdapter` | tmux/ | window-level ops on the ccx session; `TmuxWindowInfo.managed` / `ccxKind` tell ccx windows from the user's |
| `TmuxServerControl` | tmux/ | server options + hooks, pane ids, lazy placeholders, `wait-for` release, pane ops, bracketed paste |
| `TmuxViewSessions` | tmux/ | grouped view session per client (`ccx-view-<id>`), attach argv |
| `TmuxServer` | tmux/ | `TmuxAdapter & TmuxServerControl & TmuxViewSessions` (what the tmux track implements) |
| `ScreenInspector` | threads/ (over tmux) | `capture-pane` → `ready \| dialog \| trust \| input_pending \| unknown` |
| `PtyBridge`, `PtySession` | pty/ | WS `/v1/threads/:id/pty` and `/v1/lanes/:id/pty` ⇄ `tmux attach` of a view session |
| `LaneTracker` (class) | lanes/ | ADR 0003: observed lanes, `observeHook`, `openShell`, snapshots' `lanes` |
| `PullRequestTracker` (class) | pull-requests/ | GitHub pull requests of the threads' branches through the user's `gh`: when a repository is asked, `thread.pullRequests`, snapshots' `pullRequests` |
| `ThreadService` | threads/ | projects/threads/forks/prompts/open/trust; publishes events |
| `HookIngest` (+ `HookContext`) | hooks/ | all hook semantics; holds PermissionRequest open |
| `UnmanagedSessions` | hooks/ | principle 4: adopt sessions started outside ccx |
| `PermissionBroker` | permissions/ | create / awaitOutcome / decide / cancel / cancelForSession / expireDue / notePreToolUse |
| `TranscriptTailer` | transcripts/ | watch D23 globs, locate (D2), page (D7), batches, discovered sessions |
| `TranscriptNormalizer` | transcripts/ | jsonl line → `TranscriptMessage[]` + meta + task notifications |
| `ForkDetector` | transcripts/ | D5/D6 lineage |
| `AgentTracker` (+ `AgentSignal`) | agents/ | D19–D21 rules for hook and transcript signals |
| `Recovery` | recovery/ | D29 start-up reconcile |
| `Installer` | cli/install.ts over packages/hooks | writes `HOOK_REGISTRATIONS`, statusline wrapper |
| `EventBus`, `Clock`, `IdProvider`, `WorktreeManager` | events/, clock.ts, ids.ts, git/ | unchanged |

## Decision map

Every accepted decision and its owning module. "→" names the interface or file where it is enforced.

### ADR 0001 decisions (D1–D35)

| # | Decision (short) | Owner |
|---|---|---|
| D1 | Resume = `claude --resume <activeSessionId>` in the thread's own worktree; no symlinks, no `--continue` | threads/launch.ts (`LaunchMode.resume`) |
| D2 | Locate transcripts by `glob(~/.claude/projects/*/<sid>.jsonl)`, exactly one hit; never trust `SessionStart(resume).transcript_path`; expect jsonl-less project dirs; never decode dir names | transcripts/ → `TranscriptTailer.locate`; hooks/ stores the real path via `Store.updateSession` |
| D3 | Create sessions interactively in the TUI, never `-p` | threads/launch.ts |
| D4 | App/MCP fork: fresh `--session-id X`, `Thread.pendingSessionId` before launch, confirm on `SessionStart(fork, X)`, fork point once the file exists, recovery re-runs the fork with the same X | threads/ (`LaunchMode.fork.newSessionId`, `sessionStarted`), recovery/ (`RecoveryReport.pendingForks`) |
| D5 | Parent detection: `derived-from` first (drop self/subprocess/compact), uuid set-membership fallback, birth-time tie-break, else ambiguous | transcripts/ → `ForkDetector.detect` → `Session.parentSessionId/parentVia/parentCandidates` |
| D6 | Fork point = `parentUuid` of the first child line not in the parent; "msg #N" index | transcripts/ → `Session/Thread.forkPointMessageUuid`, `Thread.forkPointMessageIndex` |
| D7 | Render by walking `parentUuid` from the newest leaf; splice compact boundaries via `logicalParentUuid` | transcripts/ → `TranscriptTailer.page` (`GET /v1/threads/:id/transcript`) |
| D8 | Hook → thread: `CCX_THREAD_ID`, then `TMUX_PANE`, then claude PID | packages/hooks (headers `HOOK_HEADERS`), hooks/ (`ThreadFilter.tmuxPaneId`) |
| D9 | SessionStart source table (startup/resume/clear/compact/fork, unknown fork id = `/branch`) | hooks/ + threads/ (`ThreadService.sessionStarted`) |
| D10 | TUI `/fork` background sessions: discover via tailer / `claude agents --json` | transcripts/ (`onNewSession`) → hooks/ (`UnmanagedSessions.adopt`), see Q2 |
| D11 | `claude agents --json [--all]` as live cross-check | recovery/ (and periodic check in hooks/) |
| D12 | Permission mechanism = `PermissionRequest` command hook, matcher `*` | packages/hooks, protocol `HOOK_REGISTRATIONS` |
| D13 | Hook behaviour: no thread → exit 0 at once; long-poll; print daemon JSON verbatim; errors → no output; exit on SIGTERM | packages/hooks (permission hook); daemon side `PermissionHookOutput` (server/ raw route) |
| D14 | No separate fallback phase: TUI prompt and phone race, first answer wins | permissions/ (cancel paths), SPEC M6 wording (amendments) |
| D15 | 600 s hook timeout / 590 s client / 580 s daemon expiry | protocol `PERMISSION_*` constants; permissions/ (`expireDue`); packages/hooks |
| D16 | Stale cards: PostToolUse match (or later PreToolUse/Stop/UserPromptSubmit) → cancel; hook disconnect → cancel | hooks/ → `PermissionBroker.cancelForSession`; server/ passes `HookContext.signal` → `awaitOutcome` |
| D17 | Correlate `toolUseId` via most recent PreToolUse with same tool + input | permissions/ (`notePreToolUse`, `permission.updated`) |
| D18 | Never force a permission mode; show `permission_mode` | hooks/ → `Thread.permissionMode`, `PermissionRequest.permissionMode` |
| D19 | Agent rows: create on PreToolUse (Agent/Task, background Bash), attach ids on PostToolUse, SubagentStart → running, agentId-keyed rows for Q16 | agents/ (`AgentTracker.apply`, `AgentSignal`) fed by hooks/ and transcripts/ |
| D20 | Close rules: terminal `<task-notification>` / foreground `PostToolUse completed`; SubagentStop only refreshes; `background_tasks[]` reconciliation; shell trailer | agents/ |
| D21 | Interrupted on SessionEnd, recovery, process/pane gone | agents/ (`interruptOpen`), store (`markRunningAgentsInterrupted`), recovery/ |
| D22 | `<task-notification>` parsing only in allowed fields, require `<task-id>`, dedupe | transcripts/ (`TranscriptNormalizer` → `TaskNotification`) |
| D23 | Tailer globs (sessions, subagents incl. workflows, meta.json, shell outputs from `backgroundOutputPath`) | transcripts/ |
| D24 | Byte offsets, partial lines, defensive parsing; tailer creates agent rows when hooks were missed | transcripts/ → agents/ |
| D25 | Gated prompt injection: hook-state gate, screen gate, bracketed paste, re-check, Enter, confirm by UserPromptSubmit | threads/ (`sendPrompt`, `ScreenInspector`), tmux/ (`pasteBracketed`, `sendKeysToPane`); `PromptResponse.delivery` |
| D26 | Leading `/` and `!` run commands; explicit flag needed | threads/ (`PromptRequest.asCommand`, Q10) |
| D27 | Window launch: `exec env CCX_*=… claude`, scrubbed server env (session markers + `ORCA_*` only; backend vars kept, DECISIONS "later"), store window/pane ids, `remain-on-exit`, `focus-events`, `pane-died` hook | tmux/ (`env.ts`, `TmuxServerControl.configureServer`, `paneRef`), threads/launch.ts (`LaunchSpec`) |
| D28 | Exit detection by `pane-died`, `#{pane_dead}`, SessionEnd; never by `pane_current_command` | tmux/ + hooks/ (`ThreadStatus.exited`, `Thread.exitCode`) |
| D29 | Lazy recovery: placeholder per window blocking in `wait-for ccx-open-<tid>`, pinned released at once, single release per open, window-changed / client-attached safety net | recovery/ + tmux/ (`newLazyWindow`, `release`); threads/ (`openThread`); `ThreadStatus.dormant` |
| D30 | Trust dialog: detect with `capture-pane` after every launch, surface it | threads/ (`ScreenInspector` → `Thread.awaitingTrust`), Q12 |
| D31 | PTY via `Bun.spawn(…, { terminal })`, `TMUX=""`, `TERM=xterm-256color`; fallback bun-pty; never node-pty | pty/ (`PtyBridge`) |
| D32 | One grouped view session per terminal pane; `destroy-unattached` only after attach | tmux/ (`TmuxViewSessions`), pty/ |
| D33 | Hand-rolled stdio MCP, `--mcp-config` per launch, `-32601` for unknown methods | packages/mcp; threads/launch.ts adds `--mcp-config` |
| D34 | Hooks are additive with user/Orca/plugin hooks; scrub `ORCA_*` | packages/hooks installer (`Installer`), tmux/ (server env) |
| D35 | Statusline relay wraps the user's command, one atomic POST, every field optional | packages/hooks (relay), hooks/ (`Statusline` ingest) |

### ADR 0001 questions (all accepted as proposed)

| # | Accepted answer | Owner |
|---|---|---|
| Q1 | D5/D6 replace SPEC §4.3's leading-uuid rule | transcripts/ (`ForkDetector`) |
| Q2 | `/branch`: window's thread follows the new session; old session kept as a closed (`exited`) sibling fork node. `/fork`: fork thread (`unmanaged`) with an "open in tmux" action | hooks/ (SessionStart unknown fork id), transcripts/ (`onNewSession`), threads/ (open action) |
| Q3 | Close on terminal notification / `PostToolUse completed`; SubagentStop refreshes only; hooks list adds PostToolUse + SubagentStart | agents/; protocol `HOOK_REGISTRATIONS` |
| Q4 | `needs_input` + push from PermissionRequest; Notification is backup | hooks/, permissions/, packages/push |
| Q5 | M6 reworded: terminal can always answer; phone can answer for up to the timeout (600 s) | permissions/; spec-amendments |
| Q6 | Unmanaged sessions shown, no phone permission cards | hooks/ (`UnmanagedSessions`, `Thread.unmanaged`), packages/hooks permission hook (exit 0 without thread id) |
| Q7 | PreToolUse/PostToolUse matcher `Agent\|Task\|Bash`; tailer fills `toolUseId` for other tools | protocol `HOOK_REGISTRATIONS`; permissions/ + transcripts/ |
| Q8 | `ThreadStatus` adds `exited`, `dormant`; `done` is user-set; Agent statuses enumerated; `pendingSessionId`, `tmuxPaneId`, `agentId`, `backgroundTaskId`, `parentAgentId` | protocol schemas; threads/ (`updateThread` `done`), hooks/ |
| Q9 | Never force `--permission-mode`; show the mode; `--dangerously-skip-permissions` only by the user's setting | threads/launch.ts (C28), threads/claude-settings.ts, hooks/ (`permissionMode`) |
| Q10 | `PromptRequest.asCommand`; without it a leading `/` gets a space; `!` per H5 baseline | threads/ (`sendPrompt`) |
| Q11 | Dedicated `tmux -L ccx`, `ccx attach <thread>`, grouped view session per client | tmux/ (`DEFAULT_TMUX_SOCKET`), config/ (`CCX_TMUX_SOCKET` default `ccx`), cli/ (`attach`, `ssh-attach`) |
| Q12 | Never auto-accept trust; one-click human action in the app | threads/ (`trustThread`, `POST /v1/threads/:id/trust`), apps |
| Q13 | Pre-allow `mcp__ccx` only with 0002 D17 caps in place | `Installer` (off by default), packages/mcp |
| Q14 | Global CLAUDE.md line worded "if the `rename_thread` tool is available…" | `Installer` / docs |
| Q15 | Keep the user's MCP servers; lazy recovery limits cost | recovery/ (no eager launches) |
| Q16 | Agents without `tool_use_id` keyed `agent:<agentId>`; `status:"forked"` treated as async; reproduce in M2 | agents/ |

### ADR 0001 §4.3 reconciliations with ADR 0002 (S1–S14, all accepted)

| # | Accepted resolution | Owner |
|---|---|---|
| S1 | 600/590/580 s, with 0002's one-shot/expiry rules at 580 s | protocol constants, permissions/ |
| S2 | Cancel on matching PostToolUse (or later PreToolUse/Stop/UserPromptSubmit), not only on disconnect | permissions/ (`cancelForSession`), hooks/ |
| S3 | `toolUseId` filled by correlation, not from the payload | permissions/ (`notePreToolUse`) |
| S4 | Fail safe holds for TUI; `-p` auto-denies (tests only) | packages/hooks tests (C34) |
| S5 | Bracketed paste only; tmux shim requires `paste-buffer -p` | tmux/ (`pasteBracketed`), threads/ (C22 test) |
| S6 | `!`/`/` prefixes run commands; explicit UI choice | threads/ (`asCommand`), apps |
| S7 | Never auto-accept trust; no "Down, Enter" | threads/ (trust only via `trustThread`) |
| S8 | Test whether `--fork-session` carries session grants (still open) | permissions/ track test in M2/M6 |
| S9 | Different thread on `SessionStart(resume)` = session moved (audited); reject other disagreeing events | hooks/ (session binding), audit/ |
| S10 | Event allowlist adds `PermissionRequest`, `PreCompact` (and `SessionEnd`, `SubagentStart`) | protocol `HookEventName`, `HOOK_EVENT_NAMES` |
| S11 | `ccx ssh-attach` uses a grouped view session on `-L ccx` | cli/ (`ssh-attach`), tmux/ (`TmuxViewSessions`) |
| S12 | `CCX_*` env in the pane command is fine; token never in argv/env | threads/launch.ts |
| S13 | No `updatedPermissions`; `PermissionHookOutput` has no such field | protocol schema, permissions/ |
| S14 | Non-blocking hooks ≤ 500 ms total | protocol `HOOK_TOTAL_TIMEOUT_MS`, packages/hooks |

### ADR 0002 §1a (H1–H7: baseline column adopted)

| # | Baseline in force | Owner |
|---|---|---|
| H1 | One token `$CCX_HOME/token` on both listeners; iOS gets it by QR pairing; revoke = `ccx token rotate` | config/ (token), server/ (auth), cli/ (`pair`, `token rotate`) |
| H2 | Any authenticated client may decide; bound to id + threadId + inputDigest, one-shot, expiring, audited; no MCP decide tool | permissions/ (`decide`, `Store.settlePermission`), server/, audit/; protocol `PermissionDecisionRequest` requires `threadId` + `inputDigest` |
| H3 | Cross-project MCP spawns allowed to registered projects only (`projectId`; a `repoPath` is refused), capped, audited | threads/mcp-caps.ts (MCP origin = `X-Ccx-Thread-Id` on `POST /v1/threads` / `…/fork`), packages/mcp |
| H4 | Caps and rate limits on MCP-origin spawns only (`Thread.spawnedBy`): 20 live, 4 children per parent, depth 3, 1 per 20 s per parent, 10 per hour | threads/mcp-caps.ts |
| H5 | MCP prompts with `!`/`/`/`#` accepted (Q10 rules still apply), logged in full (`mcp.spawn` audit entry), badged, sent as claude's argument or a bracketed paste | threads/, audit/, apps (badge from `spawnedBy`) |
| H6 | `permissions.deny` for `$CCX_HOME/**` only via `ccx install --harden` | `Installer.harden` |
| H7 | Push carries ids only; NSE fetches details; Allow only after a successful fetch | packages/push, apps/ios |

### ADR 0002 decisions (D1–D23) and controls (C1–C38)

| Decisions | Controls | Owner |
|---|---|---|
| D1–D5 listeners, Tailscale IP, rebinding, serve mode, no Funnel (PTY on both listeners: DECISIONS "later") | C1–C4, C19 | net/, config/bind.ts, server/http.ts |
| D6–D8 ACL guidance, whois, Host/Origin allowlists | C6, C15 | net/, server/ middleware |
| D9–D10, D13 token format, WS auth, rotation (H1 baseline) | C7–C14, C16 | config/token.ts, server/auth.ts, ws.ts |
| D11–D12 pairing, client storage | C23, C24, C30 | cli/ (`pair`), server/, apps |
| D14 hook/statusline ingest (allowlist, 2 MiB cap, thread binding) | C17, C18 | server/, hooks/, packages/hooks |
| D15 permission decisions (H2 baseline) | C33–C35 | permissions/, store/, audit/ |
| D16 audit log + redaction | C16, C35 | audit/ |
| D17 MCP controls, sanitizing, argv-only spawning | C21, C22, C25–C28 | threads/, server/ `/v1/mcp/*`, packages/mcp |
| D18 rendering untrusted content | C29, C31 | apps/macos, apps/ios |
| D19 SSH (`ccx ssh-attach` → grouped view session, Q11/S11) | C32 | cli/, apps/ios |
| D20 push | C36, C37 | packages/push |
| D21 exports in `.ccx/exports` (git-ignored via `info/exclude`) | C20 | hooks/ (Stop export writer) |
| D22–D23 fixtures, supply chain | C38 | CI, fixtures/ |

## Runtime layout

| Thing | Value |
|---|---|
| State dir | `$CCX_HOME` (default `$HOME/.ccx`, mode 0700) |
| Token | `$CCX_HOME/token`, `ccx_` + 32 random bytes base64url, mode 0600, created atomically on first run; `ccx token rotate` replaces it and SIGHUPs the daemon (sockets close with 4401). A foreign-owned `$CCX_HOME` or token is refused; a loose `$CCX_HOME` is tightened to 0700 |
| Database | `$CCX_HOME/ccx.db` (schema v3: + `projects.kind`, `threads.cwd`, `lane_owners`; `''` = absent worktree/branch). Before a newer build changes the schema it copies the file to `ccx.db.v<old version>` (0600, only the last one) |
| Worktrees | `repo` projects: `<repo>/../.ccx-worktrees/<repo-name>/<title-slug>-<6 id chars>` on branch `ccx/<same slug>`; `CCX_WORKTREE_ROOT=/abs` gives `<root>/<repo-name>/<slug>`. `workspace` projects: none (claude runs at the workspace root; the session's own worktrees are lanes) |
| Stop exports | `<worktree>/.ccx/exports/<threadId>/<ts>.md`, git-ignored through `info/exclude`, else `$CCX_HOME/exports/<projectId>/<threadId>/` (0002 D21) |
| Port | `CCX_PORT`, default 47800 |
| Bind | `127.0.0.1` and the Tailscale IPv4 (from `tailscale ip -4`, 100.64.0.0/10 on `utun*`). Never `0.0.0.0` or `::`. `CCX_TAILSCALE=off` gives localhost only |
| tmux | Dedicated server `tmux -L ccx` (`CCX_TMUX_SOCKET` overrides; tests `ccx-test-<pid>`), session `ccx`, one window per thread named by thread id (`@ccx_kind thread`), one shell window per opened lane named by lane id (`@ccx_kind lane`), targeted by `#{pane_id}`. Windows without `@ccx_kind` (a shell the user opened in session `ccx`) are never matched, reported, respawned or killed. Clients attach through grouped view sessions `ccx-view-<clientId>` with `status off`: `ccx attach <thread\|lane>`, the PTY bridge, iOS `ccx ssh-attach`. The user's default tmux server is never touched |
| claude | `CCX_CLAUDE_BIN` (default `claude`), launched in `Thread.cwd` as `/usr/bin/env -u CLAUDECODE -u <session markers present>… -u ORCA_*… CCX_THREAD_ID=… CCX_DAEMON_URL=… CCX_HOME=… CCX_LAUNCH_HOOKS=1 claude --mcp-config $CCX_HOME/mcp.json --settings $CCX_HOME/launch-settings.json …`. Session markers = `tmux/env.ts SESSION_MARKERS` (`CLAUDE_CODE_SESSION_ID`, `_ENTRYPOINT`, `_CHILD_SESSION`, …); backend settings (`CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`, `ANTHROPIC_*`, `AWS_*`, …) are inherited unchanged. Never `--remote-control`. The token is never placed in argv or env |
| codex | `CCX_CODEX_BIN` (default `codex`), for threads of Codex only: see "Codex threads" |
| Launch files | `$CCX_HOME/mcp.json` (D33) and `$CCX_HOME/launch-settings.json` (hooks, below), both 0600, rewritten at every daemon start |
| Lineage search | `$CCX_HOME/lineage-searched.json` (0600): how far each transcript was searched for the first message of which session (D5 fallback), so that a restart reads only what was added since. A cache: deleting it costs one more search |
| Audit | `$CCX_HOME/audit.jsonl` (0600, append-only, rotated at 10 MiB, 5 kept, secrets redacted; 0002 D16) |

## Data flow

```
claude TUI (tmux -L ccx, window = thread id)
  ├─ hooks / statusline relay ──POST /v1/hooks/:event (bearer)──▶ HookIngest ──┬─▶ PermissionBroker (long-poll)
  │                                                                            ├─▶ AgentTracker
  │                                                                            ├─▶ LiveText ─▶ transcript.partial
  │                                                                            └─▶ ThreadService / Store
  └─ ~/.claude/projects/**.jsonl ──▶ TranscriptTailer ─▶ Normalizer ─▶ transcript.appended
                                         ├─▶ ForkDetector ─▶ Session lineage
                                         └─▶ AgentTracker
CLI / desktop / iOS ──HTTP (bearer)──▶ server ──▶ ThreadService ──▶ Store (SQLite)
                         │                          ├─▶ TmuxServer (windows, lazy release, gated paste)
                         │                          └─▶ WorktreeManager (git worktree)
                         ├─ GET /v1/lanes, POST /v1/lanes/:id/shell ─▶ LaneTracker ◀─ hooks (cwd, `worktree` Bash)
                         └─ WS /v1/threads/:id/pty, /v1/lanes/:id/pty ─▶ PtyBridge ─▶ tmux attach (view session)
                                                    ▼
                                                 EventBus ──▶ WS /v1/events ──▶ apps, `ccx watch`
```

- Every state change goes through ThreadService, HookIngest, PermissionBroker or AgentTracker. Each writes the Store
  and then publishes one event on the bus. The server never writes the Store directly.
- Events carry a monotonic `seq` (per daemon process) and `ts`. On WS connect the server sends a `snapshot`
  event (`seq = bus.lastSeq`) unless `?since=<seq>` can be served from the bus replay buffer
  (`EventBus.since`). `snapshot` is never published on the bus.
- Auth: `Authorization: Bearer <token>` on every route, including the WS upgrades and hook ingest.
  WebSocket clients that cannot set headers may offer the subprotocol `ccx.bearer.<token>` (loopback only).
  Tokens in query strings are rejected. Comparison is constant time (`server/auth.ts`).

## Protocol

- Timestamps are Unix epoch milliseconds (integers) everywhere. Optional fields are omitted rather than set to `null`.
- Entities: `Project.kind` = `repo | workspace` (absent = `repo`); `Thread.cwd` = where claude runs (always sent;
  `worktreePath` / `branch` absent for workspace threads); `Lane` (ADR 0003);
  `Thread.status` = `working | needs_input | idle | exited | dormant | done | failed` (`done` user-set only);
  `Agent.status` = `starting | running | done | failed | stopped | interrupted`; `PermissionRequest.status` =
  `pending | allowed | denied | expired | cancelled`; `Session.source` = `startup | resume | clear | compact | fork | unknown`.
- Event types: `project.created`, `project.updated`, `thread.created`, `thread.updated`, `thread.deleted`,
  `thread.status`, `session.started`, `session.updated`, `agent.started`, `agent.updated`, `agent.ended`,
  `statusline`, `transcript.appended`, `transcript.partial`, `permission.requested`, `permission.updated`, `permission.resolved`,
  `lane.updated`, `lane.removed`, `lane.conflict`, `snapshot`. TS gets real discriminated unions (`Event`, `EventOf<T>`, `EventPayload<T>`, `EVENT_TYPES`;
  `TranscriptMessage`, `TranscriptMessageOf<K>`, `TRANSCRIPT_MESSAGE_KINDS`). Swift gets one merged struct per union
  (switch on `type` / `kind`), because quicktype cannot emit unions of object types.
- Routes (`ROUTES` in `packages/protocol/src/routes.ts`):

  | Route | Body → response |
  |---|---|
  | `GET /v1/health` | → `HealthResponse` |
  | `GET /v1/state` | → `StateSnapshot` (pending permissions only; open agents and the newest 50 ended ones of each thread; `lanes`) |
  | `WS /v1/events[?since=]` | `Event` stream |
  | `POST /v1/projects` | `CreateProjectRequest` → `CreateProjectResponse` (201 new / 200 existing); a git repo → `repo`, a folder of repos → `workspace` |
  | `POST /v1/threads` | `CreateThreadRequest` → `CreateThreadResponse` |
  | `PATCH /v1/threads/:id` | `{title?, statusNote?, icon?, pinned?, done?}` → `UpdateThreadResponse` |
  | `POST /v1/threads/:id/open` | tab opened: release lazy window / restart exited claude / re-run pending fork → `OkResponse` |
  | `POST /v1/threads/:id/trust` | human trust answer (Q12); 409 without a dialog → `OkResponse` |
  | `POST /v1/threads/:id/prompt` | `{text, submit?, asCommand?}` → `PromptResponse {ok, delivery?}`; 409 while busy/dialog |
  | `POST /v1/threads/:id/fork` | `ForkThreadRequest` → `ForkThreadResponse` |
  | `DELETE /v1/threads/:id[?force=true]` | → `DeleteThreadResponse` |
  | `GET /v1/threads/:id/transcript?sessionId&agentId&cursor&limit` | → `TranscriptPage` |
  | `WS /v1/threads/:id/pty?cols&rows` | binary = terminal bytes; text = `PtyClientMessage` / `PtyServerMessage` (loopback and Tailscale) |
  | `GET /v1/lanes[?threadId&projectId]` | → `ListLanesResponse` |
  | `POST /v1/lanes/:id/shell` | shell window (not claude) in the lane's worktree → `LaneShellResponse {ok, laneId, tmuxWindow, created}` |
  | `WS /v1/lanes/:id/pty?cols&rows` | same frames as the thread PTY (the `threadId` fields carry the lane id); makes the shell on demand |
  | `POST /v1/permissions/:id` | `{decision, threadId, inputDigest, message?}` → `PermissionDecisionResponse`; 409 mismatch/decided, 410 expired/cancelled |
  | `POST /v1/hooks` | `HookIngestRequest` → `HookIngestResponse` (`hookOutput` for PermissionRequest) |
  | `POST /v1/hooks/:event` | raw hook stdin + `X-Ccx-Thread-Id`/`X-Ccx-Tmux-Pane`/`X-Ccx-Claude-Pid` (all optional: none = unmanaged) → 204, or the `PermissionHookOutput` JSON to print (long-poll ≤ 580 s); loopback only |
  | `POST /v1/statusline` | raw statusline stdin + headers → 204; loopback only |

- Delete semantics: a workspace thread only loses its window and row (no worktree, no branch, lanes untouched).
  Otherwise, without `force`, an unmerged branch **or a dirty worktree** returns 409 `branch_unmerged`
  and nothing is deleted. The client confirms by retrying with `force=true`. A worktree or branch shared with
  another thread (a fork without its own worktree) or the repo itself (`worktree: false`) is never removed.
  Child forks of a deleted thread are kept and become top-level (`thread.updated` is published for each).
- Initial prompts (`POST /v1/threads`, fork, and a prompt to a dormant/exited thread) are passed as claude's positional
  argument, so nothing is typed into a TUI that may still show a dialog. Over 8 KiB (the tmux message limit) the prompt
  goes through a 0600 file in `$CCX_HOME/prompts` that the launch command reads and deletes; at most 256 KiB
  (`delivery: "launched"`). Prompts to a running claude follow D25 (`submitted` or `pending`).
- Additions beyond SPEC §3 are listed in `docs/spec-amendments.md` §3.

## Start-up and shutdown

`startDaemon` (daemon.ts):

1. config (`$CCX_HOME` 0700, token 0600, bind addresses) → SQLite store → event bus, audit log, `tmux -L ccx`
   client, git;
2. `launch-settings.json` and `mcp.json` are (re)written; the launch context reads the bound URL lazily;
3. ThreadService, PermissionBroker, transcripts (tailer + AgentTracker + ForkDetector + pipeline, with
   ThreadService as the fork sink), HookIngest (broker, tracker, pipeline D21, tailer, audit), PTY bridge;
4. the server binds with its **gate closed**: every route except `/v1/health` answers 503 `unavailable`
   (hooks treat that as "no daemon" and fail safe). Binding first is only needed so an ephemeral port is known
   before lazy placeholders embed `CCX_DAEMON_URL`;
5. **recovery** runs (below), then the gate opens: reconcile before serving;
6. the transcript tailer, the pane monitor and the lane tracker (first scan, then every 30 s) start.

`stop()` (SIGINT/SIGTERM via `ccx daemon`): pane monitor, pending Stop exports, tailer, permission broker (waiting
hooks get `{}` so the TUI keeps its prompt), trust probes, then the server (PTY view sessions the daemon created
are closed), then SQLite. tmux, its windows and every claude keep running.

## Hooks for managed threads (decision, 2026-12-13 integration)

Problem: a claude the daemon launches must report its hooks even when the user never ran `ccx install`, and must
not report them twice when ccx is also installed globally (`~/.claude/settings.json`).

Decision: **always inject, and let a global copy stand down by a per-process marker.**

- Every launched claude gets `--settings $CCX_HOME/launch-settings.json`, holding exactly `HOOK_REGISTRATIONS`
  (same scripts, matchers and timeouts as `ccx install`, no statusLine) with the marker argument
  `--ccx-launch` at the end of each command (or of its `args`), and `CCX_LAUNCH_HOOKS=1` in its env (both are in
  the pane command, so respawns keep them).
- `ccx-hook` and `ccx-permission-hook` exit 0 at once, silently, when `CCX_LAUNCH_HOOKS=1` and they were not
  called with `--ccx-launch`. That is the globally installed copy inside a ccx-launched claude.
- `--settings` merges with user settings (VERIFIED, ADR 0001 §3.10), so the user's and Orca's hooks keep running
  (D34). The two ccx command strings differ, so Claude Code's dedupe of identical commands can never drop the
  injected one and keep the inert one.
- Plain-terminal claude: no marker env, no `--settings`; the global install reports as before (unmanaged
  sessions, principle 4).

Rejected: "inject only when no global install is found" (races with install/uninstall while claude runs, and a
partial or stale install would double-fire or miss events); relying on Claude Code's dedupe of identical command
strings (unverified, and the global command carries a `CCX_HOME=` prefix and `# ccx:managed` marker, so the strings
would not match anyway). The statusline is not injected: `statusLine` is single-valued and a flag setting would
replace the user's own; the relay needs `ccx install`.

Tests: `packages/hooks/test/launch.test.ts` (a real install plus the launch settings: every event reaches a mock
daemon exactly once inside a launched claude, and once from a plain terminal), `threads/launch.test.ts` (argv +
env), `test/e2e.test.ts` (the pane shows `--settings … hooks: 1`).

## Codex threads

A thread with `agent: "codex"` runs the real Codex terminal in its window. The window's command (`codex/launch.ts`) is a
small script that needs no daemon:

1. end a server that is left over from before (its pid file, and a command line that names this thread's socket);
2. start `codex app-server --listen unix://$CCX_HOME/codex/run/<threadId>.sock` with ccx's MCP server as a `-c` setting
   (on the terminal's own command line Codex ignores it), pid and output next to the socket;
3. `exec codex --remote unix://<socket> -C <folder> [resume <id> | fork <id>] [-- <prompt>]`.

- One server per thread, so nothing of one tab (its folder, its tools, a crash) reaches another.
- `-C` is always there: the terminal would otherwise work in the server's folder.
- No model, sandbox or approval flag, and nothing that trusts a folder. The user's Codex settings decide; "skip
  permissions" is Claude's alone.
- The environment is Claude's launch (above) without its hooks, and without what a running Codex sets for its children
  (`tmux/env.ts CODEX_MARKERS`). `CODEX_HOME` and keys stay.
- Codex must be 0.177.0 or newer and signed in, or use a model provider that needs no account. Codex itself is asked
  (`codex login status`, then `account/read`); its `auth.json` is never read (`install/prereqs.ts checkCodex`).

The server ends with its window, but one in the middle of a turn finishes the turn first, alone, and keeps the
conversation locked. `codex/links.ts` ends it: after a delete at once (TERM after 0.7 s, again 0.3 s later, KILL after 2 s),
and otherwise when a look every 3 s finds that the window's process, the leader of the server's group, is gone. Commands
that such a server was running are ended too. A pid alone is never enough: other programs run Codex servers as well.

### Following it

`codex/links.ts` keeps one link (`codex/link.ts`) per server whose window runs. The link is a second client of the server
beside the terminal, over a WebSocket on the unix socket (`codex/rpc.ts`). The screen is read only before something is
typed there (`codex/screen.ts`): whether the input box has a draft, and whether it asks about a plan.

```
window ── codex --remote unix://SOCK ──┐
          codex app-server (SOCK) ◄────┤
                 ▲                     
     codex/link.ts ─ events ─▶ HookIngest.ingest(…, {agent: "codex"}) ─▶ status, title, unread, exports, branches
                   ─ items ──▶ $CCX_HOME/codex/history/<session>/<session>.jsonl ─▶ TranscriptTailer ─▶ chat, search, MCP
                   ─ questions ─▶ PermissionBroker (a card) ─ the user's answer ─▶ back to the server
                   ◀ turn/start, turn/steer, turn/interrupt, thread/settings/update
```

- **Same words as Claude.** `codex/translate.ts` turns Codex's items into the lines of a Claude transcript and its events
  into hook events. Commands are `Bash`, a patch is one `Edit` or `Write` per file, so apps that know nothing of Codex
  show them. An item it does not know is one plain line.
- **Whose event.** `HookIngest` drops an event whose agent is not the thread's: a `claude -p` that Codex runs inherits
  `CCX_THREAD_ID`.
- **The first client names the program** in Codex's requests to its provider, so the link connects only once the terminal
  has (`lsof` shows a second end of the socket; after 15 s without that it connects anyway).
- **Which conversation.** The one that began or got busy last, without agents (`parentThreadId`) and hidden ones
  (`ephemeral`). So `/new`, `/fork` and `/resume` in the terminal change the thread's session as with Claude. Going back
  to one that is still loaded is only told by its goal (`thread/goal/cleared` or `updated`, which every client gets when
  one of them opens a conversation). After a restart of the daemon, one that the terminal had left counts only if
  something happened in it since.
- **Joining** is the same at the start, after a lost connection and after a daemon restart: `thread/resume`, then
  `thread/turns/list` back to a turn the file has, then the status from the newest turn. What the server says meanwhile
  waits. A conversation without a message cannot be resumed yet; its first turn starts the join.
- **The history file** is append-only and every line has the id of its item, so nothing is written twice. Rewinding in the
  terminal (`thread/reverted`) writes it anew. It is deleted with the thread; Codex keeps its own. The words of a reply
  that was cut off are only here.

| Codex says | Thread |
|---|---|
| `turn/started` and its first message | `working`; later messages of the turn change nothing |
| `turn/completed`: completed | `idle`, unread with the reply |
| `turn/completed`: interrupted | `idle`, "Stopped" in the chat |
| `turn/completed`: failed | `idle`, failed, Codex's words as an error in the chat |
| `error` with `willRetry` | `working`, the line says "Reconnecting" |
| a conversation of this server waits for an answer for 1 s, and no card asks | `needs_input`, `pendingInput` with what is asked |
| connected and nothing is open after 3 s | `needs_input`: the terminal asks about the folder, a model or an account |
| no connection for 20 s | `needs_input`: "Undercut cannot follow this Codex; use its terminal" |
| its server ended and the terminal is still there | `needs_input`: quit Codex and open the thread again |

If `turn/completed` gets lost, an idle status (after 1 s) or a look every 15 s finds the end.

**Prompts** go to the server, so a draft in the terminal stays: `turn/start` when idle, `turn/steer` for `queue`,
`turn/interrupt` and then `turn/start` for `interrupt`. A message sent into a turn makes Codex drop the reply it is
writing, so a queued one waits in the link until that reply is complete. If the turn ended just before, the prompt starts the next one. If
the answer to a send gets lost, the message is looked for by its `clientUserMessageId` and sent again only when it is not
there; one sent into a running turn, or to a Codex that is only slow, is never sent twice, the user is told instead. While Codex waits for an answer, prompts
get a 409: a message sent then is lost when the user answers with Esc. `asCommand` and `submit: false` are pasted into the
terminal, a command only when its input box is empty; a Codex that is not running is started for it first, because on its
command line a command is something said. The prompt a thread starts with goes before one sent right after. **Stop** is
`turn/interrupt`; as with Esc in the terminal, a command that Codex has moved to the background goes on (`/stop` ends it).

### What it asks

The server sends a request to every client and takes the first answer; `serverRequest/resolved` tells the others. The link
makes a card of it (`codex/ask.ts`) through the same ingest and broker as Claude's hooks, so apps need to know nothing new.

| Codex asks | Card | Yes / no |
|---|---|---|
| to run a command | `Bash`, the reason as its description | `accept` / `decline` |
| to change files | `Edit` or `Write`; `Patch` for several, moved or deleted files | the same |
| to use a tool of an MCP server | `mcp__<server>__<tool>` | the same |
| a question (`requestUserInput`) | `AskUserQuestion` | the answers by the question's id / no answers |
| in its terminal, whether to carry out a finished plan | `ExitPlanMode` | see below |

- A card shows everything a yes allows. What it cannot show has none, and is not answered, not even with an error: a wider
  permission, a secret, a form, input for a running command, a change of an agent of Codex's that this daemon did not see
  begin, and any request it does not know. The thread then says to answer in the terminal.
- Codex waits as long as it takes, so its cards are good for 24 hours. After a lost connection or a restart of the daemon
  the server asks again, and there is a new card.
- Only Codex says when a card is done. Its next tool call says nothing about it, as several run at once.
- A no with words is a `decline`, and the words go into the same turn.
- **Plans.** "Implement this plan?" is the terminal's own question; the server does not know of it, and it stays there when
  a turn is begun from elsewhere, where one more Enter would implement the plan again. So the card exists only while the
  question is on the screen, and before anything is sent from an app one Esc takes it away. Never in a turn, which Esc
  would stop. Yes is what the terminal does: `Implement the plan.` in default mode, with the effort from before plan mode.

### Going on, forks and models

- A thread opens with `resume <id>` whenever its conversation had a message, also when ccx's copy is gone. Without one
  Codex has nothing to resume and starts anew (`threads/launch.ts codexLaunchMode`).
- Only one server may write a conversation, and one keeps what it had open until it ends. So the thread that `/fork` in
  the terminal leaves beside it cannot be opened while that terminal runs (409, which names it); it can be forked.
- **Fork:** `fork <id>`, also in the middle of the source's turn. Codex chooses the id, so there is no
  `pendingSessionId`; a fork that never came up is made again from `forkedFromSessionId`. Its history has the source's
  messages, whose turns are no news in it.
- **Models:** `GET /v1/models?threadId=` asks the thread's own server; the effort levels are each model's. Choosing holds
  from the next turn on, for this conversation. Only while Codex runs, else 409.
- **Statusline:** model, effort, context and the account's limits (`agentLimits`, by the length of their window) come from
  the server's events. A faster tier is part of the model's name, as it uses the plan up sooner.

Showing an agent and the trust button answer 409 with a sentence for the user.

## Handoff

`POST /v1/threads/:id/handoff` gives a thread to the other agent: same row, tab, folder and branch, another `agent` and
`activeSessionId` (`handoff/service.ts`). One row has one window, so two agents of a thread never run at once. Only the
user can do it, one thread at a time: the text goes to another company, and `GET` shows exactly that text first.

The text (`handoff/build.ts`) is made without a model, from the transcript and git, so it works when the first agent is out
of usage. Its first line, `[Undercut handoff from …]`, is how everything knows it: it is no title, no goal, and never quoted
in the next one.

Under the thread's lock:

| Step | When it fails |
|---|---|
| Checks: the agent is ready, the folder is there, the conversation is open nowhere else and is the one of `digest`, no turn runs unless `stopWork` | 409 with a sentence, nothing touched |
| The text, for the first time | the error, nothing touched |
| `Thread.handoff.state = starting`, still with the first agent. Its window is parked (`TmuxServer.parkPane`): it is hung up on, and a held placeholder that would resume it takes its place. After 5 s it is killed; a Codex server ends too | "did not stop": nothing else starts |
| The text again, with its last words, then the row in one transaction | the row as it was, the first agent is resumed |
| The other agent starts with the text as its prompt | the same |
| Its conversation has the text (`UserPromptSubmit`, else the transcript): `done` | it ended before: `failed`. A question at its start leaves it `starting` |

- **Nothing more for the first agent's model.** Claude Code sends what is queued as soon as a turn is interrupted, so it
  gets no Esc: hung up on, it kills its commands, notes that, and leaves an open question open. Codex goes on with a turn
  when it is hung up on, so it is interrupted first. A reply that Claude Code did not finish and prompts that were only
  queued are in no transcript; the daemon adds them. The preview has the prompts too. When the other agent does not get
  the text, they are kept for the next try.
- **`digest`** names the session, the user's last message and the last message. An agent that works writes faster than
  anybody reads, so with `stopWork` later messages are fine, as long as the user's own last one is still there. Without it
  any new message is a 409, and the client shows the new text.
- **Back again:** every session that took a handoff remembers from whom, when and at which commit
  (`sessions.handoff`). The agent it came from resumes its session and gets only what happened since. When that session is
  gone, or did not come up the last time, it starts a new one with everything.
- **Undo** resumes the first agent without a prompt, so no model is asked. It is not told what the other one did.
- **`failed`, with the other agent:** prompts get a 409, since it would know nothing of the work. When its user goes on with
  it in the terminal all the same, the thread is its own as after any handoff, and the way back has the text.
- **After a restart** (`handoff/recover.ts`, before windows are recreated) a thread in `starting` stays with the other agent
  when that runs or has the text. Else it is back with the first one, dormant, `failed`, with a sentence that says why. Claude
  gets its new session's id with the start, so that a `SessionStart` lost with the daemon does no harm.

**Whose threads.** What an agent reads goes to its own company, so its tools reach threads of its own agent only
(`threads/agent-wall.ts`): reading, messages, forks and new threads of the other are 403, the state shows them without
title, note or conversation, and a report about a thread that was handed over has none of its words. An agent can listen
to events (`ccx watch`) only while all threads are its own; the first of another agent ends that. The caller is the
thread in `X-Ccx-Thread-Id`, or for the `ccx` command in an agent's shell `X-Ccx-Agent`. There is no setting. It does not
keep an agent from files on the disk; that is its sandbox's job.

## Recovery (SPEC §4.6, D29)

Recovery runs inside `startDaemon` before the gate opens (`recovery/reconcile.ts`, lazy path): ensure the `-L ccx`
server and session `ccx`, configure server options and hooks (D27, D29.5); every managed thread without a window
gets a **lazy placeholder** window (`ccx-lazy` blocks in `tmux wait-for ccx-open-<tid>`, then execs
`claude --resume <activeSessionId>`; status `dormant`); pinned threads are released one at a time (1 s apart);
pending forks whose file never appeared are re-launched with the same `--session-id` (D4.5, `TranscriptTailer.locate`);
open agents of threads without a running claude become `interrupted` (D21); permission records left `pending` by the
previous run expire; ccx thread windows with no thread are reported, never killed; windows ccx did not create
(no `@ccx_kind`, e.g. a user shell in session `ccx`) and lane shells are ignored altogether. `POST /v1/threads/:id/open`, a PTY open, or
a direct attach (session-window-changed / client-attached hooks) releases a placeholder exactly once.

Not wired: the D11 `claude agents --json --all` cross-check (it would run the real claude binary at every start;
`RecoveryDeps.liveClaude` is the seam).

## Exit detection (D28)

`threads/monitor.ts` looks every 2 s (through `tmux/feed.ts`, which asks tmux when the processes of its panes changed,
when the daemon released a placeholder, and at least every 11 s): dead pane → `exited` with `exitCode`; lazy placeholder →
`dormant`; a pane seen dead/lazy/missing that runs again → `idle`; a window that disappears after it was seen →
`exited`; window/pane ids refreshed. `done` and unmanaged threads are never touched; only ccx thread windows
are looked at (user windows and lane shells are ignored). SessionEnd still marks
`exited` at once on a clean exit. The tmux `pane-died` hook is **not** installed (`paneDiedCommand` empty): it would
need a token-less path into the daemon (0002 D9), and polling also catches windows killed by hand. D21 for exited
threads is the transcript pipeline's sweep.

## Listener classes (ADR 0002 D1, baseline)

127.0.0.1 is `local`, the Tailscale address `remote`. Hook ingest (`/v1/hooks`, `/v1/hooks/:event`,
`/v1/statusline`) exists on `local` only (404 on `remote`), and the WS bearer subprotocol is accepted on `local`
only. `WS /v1/threads/:id/pty` and `WS /v1/lanes/:id/pty` exist on both (DECISIONS-2026-12-13 "PTY over Tailscale":
the phone gets the real TUI without SSH setup), so a remote PTY passes the same guards, whois check and header
token as every other remote route. Permission decisions record the listener class as `decidedBy`
(`local` / `remote`; H2 baseline: any authenticated client may decide). Per-device tokens are not implemented
(baseline H1).

Before authentication every request passes `server/guards.ts`: the Host must be loopback on `local` and a Tailscale
IP / `*.ts.net` / MagicDNS short name on `remote` (421), a foreign `Origin` is refused (403; loopback pages and same-host are
allowed), and credential query parameters (`?token=`) answer 400. On `remote` only: the
Tailscale peer must belong to an allowed login (`tailscale whois`; `CCX_TAILSCALE_LOGINS`, default the owner of this
node; 403, or 503 when it cannot be verified), and more than 10 failed authentications from one address in 10 minutes
answer 429. The remote address must sit on a `utun`/`tailscale` interface (CGNAT on a LAN interface is ignored), and
the daemon refuses to start when `tailscale serve`/`funnel` forwards to its port. The address is re-detected every 30 s (Tailscale
connecting after the daemon, an address change, or Tailscale going away rebinds or drops the remote listener). `CCX_TAILSCALE_BIN` points all of
this at a fake CLI in tests.

## Workspace projects and lanes (ADR 0003)

A project registered on a folder that is not a git work tree but has child directories with a `.git` *directory* is
a `workspace`. Its threads run claude at the workspace root (`Thread.cwd`), with no ccx worktree or branch;
`worktree: true` / `branch` / `baseRef` are refused, forks share the root, delete only kills the window.

`lanes/tracker.ts` (`LaneTracker`) lists every linked worktree of every child repo (`git worktree list --porcelain
-z`; the main checkout is not a lane), every 30 s and ≈ 300 ms after a `PostToolUse` Bash hook whose command contains
`worktree`. Attribution is sticky and stored (`lane_owners`): a lane first seen right after a thread's `worktree`
command (15 s window; a command naming the lane's path, directory or branch wins over the latest) is that thread's;
otherwise a lane containing a thread's hook `cwd` is that thread's; otherwise unattributed. Deleting a thread
unattributes its lanes. A thread touches a lane by owning it, by a hook `cwd` inside it, or by a Bash command naming
its path; two or more live threads (`working`/`needs_input`/`idle`) on one lane publish one `lane.conflict` per set.
`openShell` makes a `@ccx_kind lane` window running `$SHELL -l` in the lane (restarted when dead); recovery, the pane
monitor and thread deletion never touch it. ccx never creates, removes or prunes a lane.

## Testing

`bun test` preloads `apps/daemon/test/setup.ts` (via `bunfig.toml`), which for every run:

- points `CCX_HOME` and `HOME` into a fresh temp dir, so the real `~/.ccx`, `~/.claude/settings.json` and
  `~/.claude.json` are never touched
- sets `CCX_TMUX_SOCKET=ccx-test-<pid>` and kills that server on exit. Tests never use the default tmux server nor the
  production `-L ccx` server (`testTmuxSocket()` refuses any socket that does not start with `ccx-test-`)
- sets `CCX_CLAUDE_BIN` to `test/fixtures/fake-claude`. The real `claude` is never spawned
- does the same for Codex: `CCX_CODEX_BIN` is `test/fixtures/fake-codex`, `CODEX_HOME` a temp dir, and inherited `CODEX_*`
  and `OPENAI_*` variables are dropped
- sets `CCX_TAILSCALE=off` and a git identity, and unsets `TMUX`

`apps/daemon/test/e2e.test.ts` runs the M2 acceptance flow against a real daemon (ephemeral port, temp
`CCX_HOME`, temp Claude projects dir, private tmux socket, fake claude): 2 projects, 3 threads (launched with
`--settings` hooks), 1 fork via the CLI (D4 `--session-id`), `ccx watch` sees a hook status change in < 1 s,
delete, then `tmux kill-server` + daemon restart: the tree is intact and windows come back as lazy placeholders
without launching claude; `ccx thread open` releases one and resumes the latest session. It then drives a
PermissionRequest long-poll through the raw hook route and decides it over HTTP (digest-bound, one-shot), and
pages a transcript through `GET /v1/threads/:id/transcript`. A workspace scenario (`acme/` with `api/` and `web/`)
registers the workspace, starts claude at its root, sees a lane appear after a `worktree` PostToolUse hook
(attributed, in `/v1/lanes`, `ccx lanes` and `/v1/state`), opens its shell over `WS /v1/lanes/:id/pty`, and deletes
the thread without touching the lane. `src/lanes/workspace.test.ts` covers detection, attribution, conflicts,
removal and lane shells against real git and a private tmux socket.

`bun run check:codex` runs the installed Codex against a local model (`test/fixtures/fake-codex-model.ts`), with a home
folder, a `CODEX_HOME`, a daemon and a tmux server of its own. It uses no account and sends nothing out. Without it, tests
use `test/fixtures/fake-codex-server.ts`, a stand-in for `codex app-server` that can be made to say anything.

`bun run check:handoff` has the installed Claude Code and Codex hand a thread to each other, against both local models: out
of usage and back, in the middle of a turn, undo, two taps, a process that does not end, and the daemon killed at ten
moments in each direction.

Commands: `bun install`, `bun run gen`, `bun run gen:check`, `bun run typecheck`, `bun run test`, `bun run lint`.
