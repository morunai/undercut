# Decisions — 2026-12-13 (human review of ★ M0)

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
| Permission mode (Q9) | ccx never forces `--permission-mode`; the UI shows the current mode. |
| Trust dialog (Q12, S7) | Never auto-accepted; surfaced in the app as a one-click human action. |

SPEC.md amendments implied by these decisions are tracked in the M2 PR (SPEC §4.3 wording, §4.2 hook table, M6 fallback wording).
