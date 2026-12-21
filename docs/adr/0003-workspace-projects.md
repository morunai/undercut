# ADR 0003 — Workspace projects and observed lanes

- **Status:** Accepted 2026-12-13 (see [DECISIONS-2026-12-13.md](DECISIONS-2026-12-13.md), section "2026-12-13 (later)")
- **Date:** 2026-12-13
- **Scope:** protocol (`packages/protocol`), daemon (`apps/daemon`); apps consume the new fields
- **Relates to:** SPEC §3 (data model), §4.1 (tmux / worktrees), §4.7 (API); ADR 0001 D1, D4, D27; DECISIONS-2026-12-13

> TL;DR: a project is either a git **repo** (today's behaviour: one ccx worktree + branch per thread) or a
> **workspace**: a plain folder whose children are git repos. In a workspace, claude runs at the workspace root and
> ccx creates **no** worktree or branch. The worktrees the session (or its skills) creates in the child repos are
> **lanes**: ccx lists them, attributes them to a thread when it can, lets the user open a shell in one, and warns when
> two live threads touch the same lane. It never creates, removes or prunes a lane.

## 1. Context

The product principle is "small personal tool; the real Claude Code TUI in tmux is the source of truth". Many real setups
are not one repo: a folder holds an API repo, a web repo and some shared config, and the user starts `claude` in that
folder. Skills and the session itself then create git worktrees inside the child repos (`git worktree add …`) to work
on several branches at once. ccx's repo model (one worktree per thread, created by ccx) does not fit:

- the folder is not a git repo, so `POST /v1/projects` refused it;
- a ccx-made worktree of one child would hide the others from the session;
- the worktrees that matter are made by the session, not by ccx, and ccx must not fight it over them.

## 2. Decision

### 2.1 Project kinds

`Project.kind: "repo" | "workspace"` (absent = `repo`, for older daemons). Detection at registration, no flag:

| Path | Kind |
|---|---|
| inside a git work tree | `repo` (the top level is registered, as before) |
| not a git work tree, and ≥ 1 immediate child directory whose `.git` is a **directory** (a main checkout) | `workspace` (`repoPath` = the folder's realpath) |
| neither | 400 `bad_request` |

A child whose `.git` is a *file* (a linked worktree or a submodule) is not a child repo; that keeps lanes created
inside the workspace folder from being mistaken for repos. Child repos are re-listed on every scan, so a repo cloned
later is picked up.

### 2.2 Threads in a workspace

- `claude` runs at the workspace root. `Thread.cwd` = the root; `Thread.worktreePath` and `Thread.branch` are absent.
  (`cwd` is new on every thread: the directory claude runs in. For repo threads it equals `worktreePath`.)
- `POST /v1/threads` with `worktree: true`, `branch` or `baseRef` → 400. Default is no worktree.
- Fork (`POST /v1/threads/:id/fork`): same cwd, `--resume <parent> --fork-session` as usual (D4). `worktree: true` → 400.
- Delete: kills the window and drops the row. Nothing on disk is touched: no worktree, no branch, no lane.
- Recovery, lazy release, prompts, trust and statusline are unchanged (they key on the thread, not on git).

### 2.3 Lanes (observed, never managed)

`Lane {id, projectId, threadId?, repo, branch, base?, worktreePath, head, dirty?, updatedAt?}` (lane.schema.json).

- **Source of truth:** `git -C <child> worktree list --porcelain -z` for every child repo of every workspace
  project. Every entry except the main checkout is a lane. `branch` is `HEAD` when detached; `base` is the branch of
  the child's main checkout; `dirty` from `git status --porcelain`. No PR lookup (no network calls).
- **id:** `lane_` + the first 16 hex chars of sha256(worktreePath). Stable across restarts; also a valid tmux window name.
- **When:** a full scan every 30 s, and a debounced scan (≈ 300 ms) after any `PostToolUse` hook for `Bash` whose
  `tool_input.command` contains `worktree` (the hook registrations already match `Bash`).
- **Attribution** (`threadId`), first rule that applies wins, then sticky:
  1. a lane that first appears in the scan triggered by a thread's `worktree` command belongs to that thread;
  2. else a lane whose path contains a thread's hook `cwd` (the session `cd`'d into it) belongs to that thread;
  3. else unattributed. A deleted thread's lanes become unattributed. Attribution is persisted
     (`lane_owners`, schema v3), so it survives daemon restarts.
- **Events:** `lane.updated` (new or changed lane, upsert by id), `lane.removed` (git no longer lists it), and
  `lane.conflict` (warning, below). `GET /v1/state` carries `lanes`.
- **Conflict warning:** a thread *touches* a lane when it owns it, when one of its hooks reports a `cwd` inside it,
  or when one of its Bash commands mentions the lane path. When two or more **live** threads (status `working`,
  `needs_input` or `idle`) have touched the same lane, `lane.conflict {lane, threadIds}` is published once for that set.
  Nothing is blocked: this is a heads-up for the human.
- **Shell in a lane:** `POST /v1/lanes/:id/shell` makes (or restarts) a tmux window named by the lane id in session
  `ccx`, running the user's `$SHELL -l` in the lane worktree (not claude). `WS /v1/lanes/:id/pty` attaches to it like a
  thread PTY; `ccx attach <laneId>` works too. The window carries `@ccx_kind=lane` and is ignored by thread recovery
  and the pane monitor.
- **CLI:** `ccx lanes [thread]` lists lanes (all, or those attributed to a thread).

### 2.4 tmux window ownership (applies to all kinds)

ccx marks the windows it creates with the window option `@ccx_kind` (`thread` / `lane`). Recovery, the pane monitor,
orphan reporting and `killWindow` only consider marked windows (plus unmarked windows named `thr_…`, made by daemons
before this change). A shell window the user opens inside session `ccx` is never matched, reported, killed or respawned.

## 3. Alternatives considered

- **ccx creates one worktree per child repo per thread.** Rejected: N worktrees per thread for repos the task may never
  touch, and it fights the skills that already manage worktrees.
- **Lanes as managed entities (create / remove from the app).** Rejected (keep it small): git and the session own them;
  an "observe only" list cannot lose work.
- **fswatch on `.git/worktrees`.** Rejected for v1: the hook trigger plus a 30 s poll is enough and has no watcher
  lifecycle to get wrong.
- **Store lanes in SQLite.** Only attribution is stored; the lane list is re-derived from git on every scan, so it
  cannot drift from disk.

## 4. Consequences

- Protocol: `Project.kind?`, `Thread.cwd?` (always sent), `Thread.worktreePath?` / `Thread.branch?` now optional,
  `Lane`, `StateSnapshot.lanes?`, events `lane.updated` / `lane.removed` / `lane.conflict`, `ListLanesResponse`,
  `LaneShellResponse`, routes `GET /v1/lanes`, `POST /v1/lanes/:id/shell`, `WS /v1/lanes/:id/pty`. Clients must not
  assume a thread has a worktree or branch (desktop header, iOS composer/thread screen).
- Store schema v3: `projects.kind`, `threads.cwd` (back-filled from `worktree_path`), absent worktree/branch stored as
  `''`, table `lane_owners`.
- Cost: at most one `git worktree list` per child repo every 30 s plus one `git status` per lane. While refs, index and
  config are the same and the file system reported no change in the lane, neither runs (`git/watch.ts`; git status at
  least every 5 min).
- Fixtures and tests use a synthetic workspace `acme/` with child repos `api/` and `web/`.
