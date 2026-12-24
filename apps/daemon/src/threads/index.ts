/**
 * ThreadService (src/interfaces.ts) — orchestration of Store + TmuxServer + WorktreeManager + EventBus,
 * implemented by DaemonThreadService (./service.ts); PaneMonitor (./monitor.ts) keeps statuses in step with tmux.
 *
 * - createThread: resolve/register the project (projectId or repoPath), id = ids.newId("thread"), runs in the
 *   project folder unless asked for a worktree (worktree: true, or a branch given): then at
 *   defaultWorktreePath(repo, "<title-slug>-<id tail>") on branch `ccx/<slug>`; tmux window named by thread id running
 *   claude (initial prompt as claude's positional argument; `--settings` hooks, `--mcp-config`); window/pane
 *   ids stored; publishes project.created (if new) and thread.created. A failed launch rolls back the row and
 *   the fresh worktree/branch. The screen is then probed for the trust dialog (D30).
 * - forkThread (D4): requires activeSessionId; `claude --resume <sid> --fork-session --session-id <new uuid>` in a
 *   new window (Thread.pendingSessionId until SessionStart(fork) confirms it), sharing the parent's worktree
 *   unless worktree: true.
 * - sendPrompt (D25/D26/Q10): gated paste into a running claude (PromptInjector); a dormant/exited/missing
 *   window is (re)started with the prompt as its first message (`launched`).
 * - openThread: release a lazy placeholder once (D29.4), respawn a dead pane, recreate a missing window, re-run a
 *   pending fork with the same session id (D4.5). trustThread: the human's trust answer (Q12).
 * - updateThread: title, statusNote, icon, pinned, done (Q8), parentThreadId (move in the tree), groupId (move the tree
 *   into a group).
 * - Groups (threads/groups.ts): user-made thread groups per project; forks follow their root's group.
 * - deleteThread: kill window; remove the worktree / delete the branch ccx created, per the user's choices
 *   (threads/delete-plan.ts: defaults remove a clean owned worktree and a merged owned branch; a dirty worktree
 *   needs discardChanges → else CcxError("worktree_dirty")). Never for unmanaged threads or what another thread
 *   uses. Child forks are kept (they become top-level; thread.updated is published for each).
 * - Branches (threads/branches.ts): new worktrees on a new / existing / remote branch, the branch list, Thread.branch
 *   tracking (BranchTracker), rename-branch, move-worktree; linked worktrees of repo projects (WorktreeTracker).
 * - forkDetected / forkPointResolved: the transcript pipeline's ForkThreadSink (Q2, D10).
 */
export type { LaunchMode, LaunchSpec, ThreadService } from "../interfaces";
export { GROUP_COLORS, ThreadGroups } from "./groups";
export {
  buildLaunch,
  DORMANT_PROCESS,
  dormantCommand,
  type LaunchContext,
  launchArgs,
  launchEnv,
  MAX_LAUNCH_PROMPT_BYTES,
  threadCwd,
} from "./launch";
export { KeyedLock } from "./lock";
export { PaneMonitor, type PaneMonitorDeps } from "./monitor";
export { DaemonThreadService, type ThreadServiceDeps, type ThreadTmux } from "./service";
