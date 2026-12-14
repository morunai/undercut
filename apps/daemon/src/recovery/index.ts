/**
 * Recovery (SPEC §4.6, ADR 0001 D29) — reconcile SQLite with live tmux on daemon start (./reconcile.ts).
 *
 * Lazy path (deps.tmux is a TmuxServer and deps.launch is set): ensure `-L ccx` server/session, configure
 * options + hooks, one `ccx-lazy` placeholder per managed thread without a window (status `dormant`; pending
 * forks re-run with the same `--session-id`, D4.5), lazy → dormant / dead pane → exited for existing windows,
 * open agents of threads without a running claude → interrupted (deps.interruptAgents, D21), stale pending
 * permissions expired (deps.expirePermissions), pinned threads released one by one (StaggeredReleaser).
 * Legacy path (no launch context): inert dormant windows via ThreadService.recreateDormant.
 * Windows without a thread are reported as orphans, never killed. Never starts N claude processes at once.
 */
export type { Recovery, RecoveryReport } from "../interfaces";
export { createRecovery, type LiveClaude, type RecoveryDeps } from "./reconcile";
export { summarizeRecovery, TmuxWatchdog, type WatchdogDeps } from "./watchdog";
