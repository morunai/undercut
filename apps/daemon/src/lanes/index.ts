/**
 * Lanes (ADR 0003): git worktrees inside workspace projects, created by claude sessions, observed by ccx.
 * - scan.ts     child repos of a workspace, `git worktree list` → lanes, lane ids
 * - tracker.ts  LaneTracker: periodic + hook-triggered scans, attribution, conflict warnings, lane shells
 */
export { isInside, LANE_ID_RE, laneId, listChildRepos, type ScannedLane, scanWorkspace } from "./scan";
export { type LaneHookInput, LaneTracker, type LaneTrackerDeps } from "./tracker";
