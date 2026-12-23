# Decisions — 2026-12-13 (review of ★ M0)

Applies to [0001-poc.md](0001-poc.md) and [0002-security.md](0002-security.md). Both move from **Proposed** to **Accepted**
with the answers below. Where this file and an ADR differ, this file wins.

| Topic | Decision |
|---|---|
| ADR 0001 §4 (Q1–Q16, S1–S14) | **All proposals accepted** as written in the "Proposal" / "Recommendation" / "Suggested resolution" columns. |
| ADR 0002 §1a (H1–H7) | **Baseline column adopted** for v1 (SPEC-conformant). |
| Fork detection (Q1) | D5/D6 (`derived-from` first, uuid set-membership fallback, birth-time tie-break) replaces SPEC §4.3's leading-uuid rule. |
| tmux server (Q11, S11) | Dedicated server **`tmux -L ccx`**, session `ccx`, window per thread; `ccx attach <thread>` helper; one grouped view session per attached client (desktop, iOS SSH). The user's default tmux server is never touched. |
| Tokens / approvals (H1, H2) | **One token** (`$CCX_HOME/token`) valid on loopback and the Tailscale listener; iOS receives it via QR pairing. **Any authenticated client** may decide a permission; decisions are bound to permission id + threadId + input digest, one-shot, expiring, audited. Per-device tokens deferred. |
| Permission timeout (D15, S1) | Hook `timeout` **600 s**; hook script gives up at 590 s; daemon expires the record at 580 s. The TUI prompt is always available in parallel (first answer wins). |
| Agent row close (Q3) | Close on `<task-notification>` terminal status / `PostToolUse status:"completed"`; `SubagentStop` only refreshes. |
| needs_input + push (Q4) | Driven by `PermissionRequest`; `Notification` is a backup signal. |
| Unmanaged sessions (Q6) | Shown in the app (principle 4) but get no phone permission cards in v1. |
| Permission mode (Q9) | ccx never forces `--permission-mode`; the UI shows the current mode. Since 2026-12-23 the user can turn on `--dangerously-skip-permissions` for the threads ccx starts (Settings → Claude, off by default, local listener and main token only). |
| Trust dialog (Q12, S7) | Never auto-accepted; surfaced in the app as a one-click human action. |

SPEC.md amendments implied by these decisions are tracked in the M2 PR (SPEC §4.3 wording, §4.2 hook table, M6 fallback wording).

---

## 2026-12-13 (later) — keep it small: backends, tmux views, workspaces, phone terminal

Product principle, which wins over SPEC ambitions where they differ: ccx is a **small personal tool**.
The real Claude Code TUI in tmux is the source of truth; the apps are thin windows onto it. The pains it must fix:
terminal crashes that take every tab with them, manual naming, forks that should open as new tabs, and phone access
that works on **any** backend (API keys, Bedrock, Vertex, GLM and other Anthropic-compatible endpoints), where Claude
Code's own Remote Control is not available. Smallest robust thing wins. Out of scope: `--remote-control` (never
passed), APNs work, per-device tokens, a desktop chat view, multi-agent (non-Claude) support.

| Topic | Decision |
|---|---|
| Backend env (D27 amended) | The launch command and the `-L ccx` server env remove only what M0 showed harmful: `CLAUDECODE` and the per-process markers a running Claude Code exports to its children (`CLAUDE_CODE_ENTRYPOINT`, `_SESSION_ID`, `_CHILD_SESSION`, `_BRIDGE_SESSION_ID`, `_SESSION_ATTENDED`, `_CHILD_NOTES_DIR`, `_EXECPATH`, `_MESSAGING_SOCKET`, `_MESSAGING_TOKEN`, `_STARTER_READS_FOLDER_SETTINGS`; list in `apps/daemon/src/tmux/env.ts`), plus `ORCA_*`, `TMUX`, `TMUX_PANE`. Every other `CLAUDE_CODE_*` (`USE_BEDROCK`, `USE_VERTEX`, `USE_FOUNDRY`, `SKIP_*_AUTH`, `OAUTH_TOKEN`, `MAX_OUTPUT_TOKENS`, `DISABLE_*`, unknown future ones), `ANTHROPIC_*`, `AWS_*`, `CLOUD_ML_REGION`, `CLAUDE_CONFIG_DIR` is kept. Rationale: stripping all of `CLAUDE_CODE_*` broke every non-subscription backend; the evidence (resume-fork §4.8, tmux-io §2.1) only implicates the session markers. |
| tmux views | Grouped view sessions (`ccx-view-*`: desktop PTY, iOS PTY, `ccx attach`, `ccx ssh-attach`) set `status off`: the apps show their own tabs, raw thread ids are noise. Window names stay thread ids. The `ccx` session and the user's own `tmux -L ccx attach` keep their status bar. |
| Windows ccx did not create | ccx marks its windows (`@ccx_kind` = `thread` / `lane`). Recovery, the pane monitor, orphan reports, `killWindow`, `respawn`, `paneRef` and view creation only consider marked windows (and unmarked `thr_…` windows from earlier daemons). A shell the user opens inside session `ccx` is never matched, reported, respawned or killed. |
| Workspace projects | [ADR 0003](0003-workspace-projects.md) **accepted**: `Project.kind` `repo` \| `workspace` (auto-detected); workspace threads run claude at the workspace root with no ccx worktree or branch (`Thread.cwd`, `worktreePath`/`branch` optional); the worktrees sessions create are **lanes**, observed only (scan on `worktree` Bash hooks + every 30 s, attribution to the creating / working thread, `lane.conflict` warning for two live threads on one lane, shell window per lane, `ccx lanes`). Deleting a workspace thread never touches lanes. |
| PTY over Tailscale (ADR 0002 D1/D18 amended) | `WS /v1/threads/:id/pty` and the lane-shell `WS /v1/lanes/:id/pty` are served on the Tailscale listener too, behind the unchanged guards: bearer token (header only; the `ccx.bearer.*` subprotocol stays loopback-only), Tailscale whois login check, Host/Origin allowlists, no secrets in URLs, remote auth-failure limit. Rationale (keep it small): the iPhone gets the real TUI over the WebSocket it already has, with no SSH server, key or forced-command setup on the Mac. `ccx ssh-attach` remains for users who prefer SSH. Hook ingest and the statusline relay stay loopback-only. |
| Statusline tolerance (D35 restated) | Every statusline field is optional. Missing `rate_limits` / `cost` (API, Bedrock, Vertex, GLM) or `null` usage fields yield absent `Statusline` fields, never `NaN`, `Infinity`, `null` or an error; limits carry over only from an earlier sample of the same thread. Fixture: `fixtures/poc/statusline-stdin.api-backend.json`. |
