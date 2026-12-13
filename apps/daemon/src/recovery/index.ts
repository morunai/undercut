/**
 * Recovery (SPEC §4.6) — reconcile SQLite with live tmux windows on daemon start (./reconcile.ts).
 *
 * - tmux.ensureSession(); every thread without a window gets a dormant placeholder window (no
 *   claude); pinned threads resume immediately, others on first open (ThreadService.openThread).
 * - Running agents of recreated threads become `interrupted` (agent.ended published).
 * - Windows without a thread are reported as orphans, never killed.
 * TODO(M0): the lazy-resume trigger mechanism of docs/adr/0001-poc.md §3.9.
 */
export type { Recovery, RecoveryReport } from "../interfaces";
export { createRecovery, type RecoveryDeps } from "./reconcile";
