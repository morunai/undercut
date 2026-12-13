/**
 * ThreadService (src/interfaces.ts) — orchestration of Store + TmuxAdapter + WorktreeManager + EventBus,
 * implemented by DaemonThreadService (./service.ts).
 *
 * - createThread: resolve/register the project (projectId or repoPath), id = ids.newId("thread"),
 *   worktree at defaultWorktreePath(repo, "<title-slug>-<id tail>") on branch `ccx/<slug>` unless
 *   overridden (worktree: false runs in the repo itself), tmux window named by thread id running
 *   claude (initial prompt as claude's positional argument); publishes project.created (if new) and
 *   thread.created. A failed launch rolls back the row and the fresh worktree/branch.
 * - forkThread: requires activeSessionId; `claude --resume <sid> --fork-session` in a new window,
 *   sharing the parent's worktree unless worktree: true. TODO(M0): ADR 0001 D4 session-id preassignment.
 * - sendPrompt: tmux paste into a running claude; a dormant/exited thread is (re)started with the
 *   prompt as its first message. TODO(M0): §3.8 injection gating.
 * - deleteThread: kill window; remove worktree/branch only when no other thread uses them; without
 *   force, an unmerged branch or dirty worktree → CcxError("branch_unmerged") and nothing changes.
 *   Child forks are kept (they become top-level; thread.updated is published for each).
 * - openThread: start claude (resume the active session) in a dormant, dead or missing window.
 */
export type { LaunchMode, LaunchSpec, ThreadService } from "../interfaces";
export {
  buildLaunch,
  DORMANT_PROCESS,
  dormantCommand,
  type LaunchContext,
  launchArgs,
  launchEnv,
  MAX_LAUNCH_PROMPT_BYTES,
} from "./launch";
export { KeyedLock } from "./lock";
export { DaemonThreadService, type ThreadServiceDeps } from "./service";
