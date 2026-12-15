# SPEC — Undercut, a Claude Code control surface (CLI: `ccx`)

> "Claude Code Remote, but with more power. Orca, but easy to use."
> A personal tool: a daemon + native macOS app + native iOS app that wraps the **real** Claude Code CLI
> (running in tmux) with a project → thread → fork UI, live subagent views, and a Liquid Glass mobile client.

This file is the source of truth. Read it fully before any work. If something here conflicts with
your own idea of a simpler approach, the spec wins — raise it as a question in the PR instead.

---

## 0. Non-negotiable principles

1. **Claude Code only, deeply integrated.** Do not build a generic "any CLI agent" wrapper. No Codex/Gemini support.
2. **The real `claude` TUI in tmux is the source of truth.** Never replace it with Agent SDK / `stream-json` sessions.
   The user must be able to `tmux attach` at any time and see the untouched Claude Code TUI.
3. **GUI views are projections.** Chat view, agent strip and background panel are rendered from the session
   `.jsonl` transcripts + hook events. Input goes back via `tmux send-keys` (prompts) or hooks (permissions).
4. **Sessions stay interoperable with the CLI.** Anything started in the app can be `claude --resume`d in a plain
   terminal, and any session started in a plain terminal shows up in the app.
5. **Unit of work = Thread, organized as Project → Thread → Fork tree.** Tabs belong to threads, not sessions
   (a thread may span several sessions through `/clear`, compaction or forks).
6. **Claude drives the shell around it via MCP** (rename tab, spawn fork, spawn thread).
7. **Subagents and background tasks are first-class UI** (agent strip + background panel).
8. **Nothing is lost on crash.** Killing the app, the daemon, the tmux server, or rebooting must never lose the
   project → thread → fork organization, and must never require resuming sessions by hand. (This is the #1 pain point.)
9. **Security:** the daemon binds to `127.0.0.1` and the Tailscale interface only, requires a bearer token,
   never binds `0.0.0.0`, never opens ports to the internet.

## 1. Scope

**v1 (must have)**
- Daemon: projects, threads, worktrees, tmux windows, hook ingestion, jsonl tailing, MCP server, WebSocket API
- Fork tree (from app, from MCP, and auto-detected when forked inside the TUI)
- Desktop app (**terminal-first**): sidebar tree, tabs, real terminal as the main view, agent strip, background panel, statusline header
- iOS app: project/thread list, chat view, agent strip, background sheet, permission approve/deny, push

**Later (do not build until v1 ships)**
- "Branch from any message" (requires writing truncated session files — experimental)
- Stopping an individual subagent from the UI
- Light theme
- Chat view on desktop (optional toggle; iOS gets it in v1)
- Merge queue / PR creation UI

## 2. Architecture

```
iOS (SwiftUI) ─┐                    ┌─ tmux server ── window per thread ── `claude` TUI (real)
               ├─ WS over Tailscale ─┤
macOS (SwiftUI)┘   + SSH for term   └─ daemon (Bun/TS)
                                         ├─ SQLite: projects, threads, sessions, agents
                                         ├─ hook receiver (HTTP on localhost)
                                         ├─ jsonl tailer (~/.claude/projects/**)
                                         ├─ statusline relay
                                         ├─ MCP server (stdio, spawned by claude)
                                         └─ APNs push sender
```

- Every `claude` process is launched by the daemon inside tmux with env `CCX_THREAD_ID=<id>` and `CCX_DAEMON_URL`.
- Hooks and the MCP server inherit that env, so they always know which thread they belong to.
- Terminal tab: desktop uses SwiftTerm attached via the daemon's PTY bridge to `tmux attach -t ccx:<thread>`;
  iOS uses SwiftTerm over SSH (Tailscale) running the same attach.

## 3. Data model (`packages/protocol`, JSON Schema → TS + Swift)

```
Project   { id, name, repoPath, createdAt, pinned }
Thread    { id, projectId, title, kind: "issue"|"fork"|"task",
            parentThreadId?, forkPointMessageUuid?,
            worktreePath, branch, tmuxWindow,
            status: "working"|"needs_input"|"idle"|"done"|"failed",
            sessionIds: string[], activeSessionId, createdAt, updatedAt }
Agent     { id (tool_use_id), threadId, sessionId, kind: "subagent"|"shell",
            label, status, startedAt, endedAt?, transcriptPath? }
Statusline{ threadId, model, costUsd, contextPct, contextTokens, limit5hPct, limit7dPct, raw }
Event     { type, threadId, payload, ts }   // pushed over WebSocket
```

Protocol is defined once as JSON Schema in `packages/protocol/schema/`. Codegen produces
TypeScript types (daemon, MCP, hooks) and Swift `Codable` structs (iOS, macOS) via quicktype.
CI fails if generated files are out of date.

## 4. Daemon

### 4.1 tmux
- One tmux session `ccx`; one window per thread, named by thread id.
- New thread: create worktree (`git worktree add`), open window, run `claude` with env.
- Resume thread: `claude --resume <activeSessionId>` in its window.
- Fork: new worktree (optional) + new window running `claude --resume <id> --fork-session`.
- Delete thread: kill window, remove worktree, delete branch only if merged (confirm otherwise).

### 4.2 Hooks (installed into user settings by `ccx install`)
| Hook | Use |
|---|---|
| `SessionStart` | register session_id ↔ thread; detect forks / `/clear` via source field |
| `UserPromptSubmit` | status → working |
| `Notification` | status → needs_input; push to iOS |
| `Stop` | status → idle/done; export last assistant message to `.ccx/exports/<thread>/<ts>.md` |
| `PreToolUse` (Agent/Task, Bash with run_in_background) | create Agent rows |
| `SubagentStop` | close Agent rows |
| permission hook (verify name, e.g. `PermissionRequest`) | forward approval to app, block until decision or timeout |

All hooks are tiny scripts that POST JSON to the daemon and exit fast. If the daemon is down they must
exit 0 without blocking Claude Code (except the permission hook, which falls back to the normal TUI prompt).

### 4.3 Transcript tailing
- Watch `~/.claude/projects/**.jsonl` (and subagent transcript files / sidechain entries — verify layout for the installed version).
- Parse into normalized messages: user, assistant text, tool_use, tool_result, thinking, subagent events.
- Fork auto-detection: a new session whose leading message UUIDs match an existing session is a fork;
  the first diverging UUID is `forkPointMessageUuid`.

### 4.4 Statusline relay
- Wrap the user's existing statusline command: pass stdin through to it unchanged (TUI output stays identical)
  and POST the same JSON to the daemon.

### 4.5 MCP server (stdio)
| Tool | Behavior |
|---|---|
| `rename_thread(title)` | rename current thread (from `CCX_THREAD_ID`) |
| `spawn_fork(name, prompt?)` | fork current session into a new thread/tab under the current one |
| `spawn_thread(project, title, prompt)` | new thread, optionally in another project |
| `list_threads(project?)` | list threads with status |
| `set_status_note(note)` | short note shown under the tab title |

Add to the global `CLAUDE.md`: "After you understand the task, call `rename_thread` with a short title."

### 4.6 Persistence & recovery
- The daemon is the only owner of organization state (SQLite). The app holds no state that matters.
- `claude` processes live in the tmux server, never as children of the app, so closing/crashing the app kills nothing.
- Daemon runs as a launchd agent (`KeepAlive`), auto-restarts, and on start **reconciles** SQLite with live tmux windows.
- If the tmux server is gone (crash/reboot): recreate the tmux session and one window per open thread,
  **lazily** — the window runs `claude --resume <activeSessionId>` only when its tab is first opened
  (or immediately for pinned threads). Never start N `claude` processes at once on boot.
- Background shells and in-flight subagents cannot survive process death: mark them `interrupted` in the
  background panel after recovery.
- Track `activeSessionId` continuously via the `SessionStart` hook, so recovery always resumes the latest session
  of the thread (after `/clear`, compaction, or a fork).

### 4.7 WebSocket API
- `GET /v1/state` snapshot, `WS /v1/events` stream, `POST /v1/threads`, `POST /v1/threads/:id/prompt`,
  `POST /v1/threads/:id/fork`, `POST /v1/permissions/:id`, `DELETE /v1/threads/:id`.
- Bearer token auth on everything. Bind 127.0.0.1 + Tailscale IP only.

## 5. Desktop (native macOS app, `apps/macos`) — terminal-first

On desktop the user keeps working in the real Claude Code TUI. The app changes **how sessions are managed**,
not how they are used. The main view is always the terminal. SwiftUI + AppKit; it replaced the Tauri app on
2026-12-15 (see `docs/spec-amendments.md` §13).

```
┌ Sidebar ─────────┬ Tabs: [feat-auth] [↳ try Redis] [+] ────────┬ Background ─────────┐
│ ▾ Group          │ header: model · ctx% · 5h% · 7d% · $         │ ◇ subagent · 2m      │
│   Project A      │ agent strip: [● main] [○ e2e] [○ reruns]     │ >_ npm run dev  [■]  │
│    ├ feat-auth ● │ ─────────────────────────────────────────    │ ✓ finished (32)      │
│    │ └ ↳ Redis ⏸ │ real terminal (SwiftTerm → tmux attach)      │                      │
│    └ fix-cart ✓  │ ▸ child terminals (drawer)                   │                      │
└──────────────────┴──────────────────────────────────────────────┴──────────────────────┘
```
- Main view: SwiftTerm fed by the daemon's PTY WebSocket (`tmux attach` of a grouped view session).
  One tab = one terminal; switching tabs switches the attached window.
- Sidebar: groups → Project → Thread tree, forks nested with "↳", status dot, needs-input threads float to top.
- Tabs: belong to threads; fork tabs show "branched from <parent> · msg #N" breadcrumb.
- Child-terminal drawer: plain shells that belong to a thread (dev servers, tests), with their listening ports.
- Inspector (right panel): agent strip and background panel (subagents, shells); a subagent's transcript opens
  read-only there, the terminal stays visible.
- Global command palette (Cmd+K): jump to any thread across projects.
- Zero-command install: the daemon ships inside the app and is installed on first launch (`ccxd setup`:
  binary, hooks, `ccx` on PATH, launchd agent). No terminal steps.
- No full chat view in v1 (see "Later").

## 6. iOS (SwiftUI, iOS 26, Liquid Glass)

- Navigation: Projects list → Thread list (tree) → Thread screen.
- Thread screen: glass header (title + statusline), segmented agent strip (swipe between main/subagents),
  chat view, floating glass composer, glass tab bar.
- Background sheet: list of running subagents/shells + finished/failed count (mirror Claude Remote's sheet).
- Permission: push notification with Allow/Deny actions + in-app card.
- Terminal tab: SwiftTerm over SSH → `tmux attach`.
- Use system materials: `.glassEffect()`, `GlassEffectContainer`, native toolbars/sheets. Do not fake glass with blur.

## 7. Design system

- **Dark-first.** Base look inspired by knowns-ui's dark base: near-black surfaces, subtle borders, one accent.
- Tokens live in `packages/design/tokens.json` → generated Swift constants (shared by iOS and macOS).
- `.refs/knowns/` (gitignored, listed in `.worktreeinclude`): screenshots + raw notes per component.
- `docs/design/patterns.md` (committed): distilled patterns in our own words — when to use / when not,
  anatomy, states (empty, loading, error, running), mobile behavior.
- **Never copy source code from knowns-ui** or any paid kit. Learn concepts, reimplement with SwiftUI/AppKit (macOS)
  and SwiftUI (iOS).

## 8. Repo layout

```
apps/daemon      Bun + TypeScript
apps/macos       SwiftUI + AppKit (XcodeGen project), bundles the daemon
apps/ios         SwiftUI (XcodeGen project)
packages/protocol JSON Schema + codegen (TS, Swift)
packages/design  tokens + codegen (Swift)
packages/hooks   hook scripts + statusline wrapper
packages/mcp     MCP server
docs/            spec notes, design patterns, ADRs
```

## 9. Milestones (each ends with acceptance criteria; stop and wait for human review at each ★)

**M0 — Risk PoC ★**
- Resume a session created in a plain terminal from inside a *different* worktree directory; fork it with `--fork-session`.
- Determine where subagent transcripts live for the installed Claude Code version.
- Confirm the permission hook name/payload and that it can block and return allow/deny.
- ✅ Written report `docs/adr/0001-poc.md` with findings and any workaround (e.g. symlinking session files).

**M1 — Design research (parallel with M0)**
- Subagents capture knowns-ui references by component group into `.refs/knowns/`.
- ✅ `docs/design/patterns.md` + `packages/design/tokens.json` (dark).

**M2 — Daemon core ★**
- Projects/threads in SQLite, tmux windows, worktrees, hooks, status, statusline relay, WS API.
- ✅ `ccx` CLI can create/list/fork/delete threads; status changes appear in `ccx watch` within 1s.
- ✅ Recovery test: with 5 threads across 2 projects (one fork), run `tmux kill-server` and restart the daemon.
  All 5 threads and the fork tree reappear; opening each resumes its latest session automatically; zero manual `--resume`.
- ✅ Same test after a full reboot.

**M3 — MCP**
- ✅ Claude renames its own tab; `spawn_fork` creates a nested thread with a running tmux window.

**M4 — Desktop app ★**
- ✅ Sidebar tree, tabs, terminal main view (tmux attach), agent strip with subagent transcript panel,
  background panel, Cmd+K.

**M5 — iOS app ★**
- ✅ Thread list, chat view, agent strip, background sheet, composer sends prompts, Liquid Glass throughout.

**M6 — Permissions + push ★**
- ✅ Approve/deny from iPhone notification; falls back to TUI prompt if phone doesn't answer within timeout.

## 10. Workflow rules

- One PR per coherent change; small PRs.
- CI must pass: typecheck, tests, lint, protocol/design codegen up to date.
- Codex reviews each PR. Codex labels findings `blocker` / `should` / `nit`.
  Claude must fix `blocker`, should fix `should`, may defer `nit` to a tracking issue.
- Max 2 review rounds. After that, label `needs-human` and stop.
- UI PRs must attach screenshots (the running app for macOS, simulator for iOS).
- Never merge past a ★ milestone without human approval.
- Never commit secrets, client code, or real session transcripts (use redacted fixtures in `fixtures/`).

## 11. Kickoff prompt

```
Read SPEC.md fully. Follow its principles strictly.
Start M0 and M1 in parallel (use subagents for M1 component research).
Stop at the end of M0 and wait for my review of docs/adr/0001-poc.md.
```
