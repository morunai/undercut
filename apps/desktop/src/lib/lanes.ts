import type { Lane, Project, Thread, ThreadStatus } from "@ccx/protocol";

/**
 * Lanes (ADR 0003): git worktrees a workspace thread's session created inside a child repository. ccx only observes
 * them; the app lists them under their thread and can open a plain shell in one.
 *
 * Tab and pane ids are thread ids or lane ids. The daemon's PTY bridge accepts both (`select` with a lane id shows
 * the lane's shell window), so one terminal pane can switch between them.
 */
export const LANE_ID_RE = /^lane_[0-9a-f]{16}$/;

export function isLaneId(id: string): boolean {
  return LANE_ID_RE.test(id);
}

/** Last path segment ("/Users/me/acme/api" → "api"). */
export function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

/** "api @ feat/login", or "api @ a1b2c3d" when detached. */
export function laneLabel(lane: Lane): string {
  const at = lane.branch === "HEAD" ? lane.head.slice(0, 7) : lane.branch;
  return `${baseName(lane.repo)} @ ${at}`;
}

/** Folder claude runs in: `cwd` (daemons since ADR 0003), else the worktree (older daemons). */
export function threadCwd(thread: Thread): string | undefined {
  return thread.cwd || thread.worktreePath || undefined;
}

/** Short form of a path for chips: the last two segments ("…/acme/api"). The full path goes in a tooltip. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join("/")}`;
}

export function isWorkspace(project: Project | undefined): boolean {
  return project?.kind === "workspace";
}

/** Thread statuses the daemon counts as live for lane conflicts (lanes/tracker.ts LIVE). */
const LIVE: ReadonlySet<ThreadStatus> = new Set(["working", "needs_input", "idle"]);

/**
 * Threads of a `lane.conflict` warning that are still live and still exist. The warning shows only while two or
 * more remain (the daemon sends it once per set of threads; it is informational, nothing is blocked).
 */
export function liveConflictThreads(threadIds: readonly string[] | undefined, threads: Thread[]): Thread[] {
  if (!threadIds) return [];
  const live = threadIds
    .map((id) => threads.find((t) => t.id === id))
    .filter((t): t is Thread => t !== undefined && LIVE.has(t.status));
  return live.length >= 2 ? live : [];
}

export interface LaneGroups {
  /** Lanes by owning thread id. */
  byThread: Map<string, Lane[]>;
  /** Lanes of a project with no (existing) owner thread, by project id. */
  unattributed: Map<string, Lane[]>;
}

/** Groups lanes for the sidebar. A lane whose thread no longer exists counts as unattributed. Order: by path. */
export function groupLanes(lanes: Lane[] | undefined, threads: Thread[]): LaneGroups {
  const known = new Set(threads.map((t) => t.id));
  const byThread = new Map<string, Lane[]>();
  const unattributed = new Map<string, Lane[]>();
  const sorted = [...(lanes ?? [])].sort((a, b) => a.worktreePath.localeCompare(b.worktreePath));
  for (const lane of sorted) {
    if (lane.threadId && known.has(lane.threadId)) push(byThread, lane.threadId, lane);
    else push(unattributed, lane.projectId, lane);
  }
  return { byThread, unattributed };
}

function push<T>(m: Map<string, T[]>, key: string, value: T): void {
  const list = m.get(key);
  if (list) list.push(value);
  else m.set(key, [value]);
}
