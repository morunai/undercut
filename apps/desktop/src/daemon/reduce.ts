import type { Event, Lane } from "@ccx/protocol";
import type { DaemonState } from "./client";

export const emptyState = (): DaemonState => ({
  projects: [],
  threads: [],
  sessions: [],
  agents: [],
  statuslines: [],
  permissions: [],
  lanes: [],
  seq: 0,
});

function upsertBy<T>(list: T[], item: T, key: (x: T) => string): T[] {
  const id = key(item);
  const idx = list.findIndex((x) => key(x) === id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

const byId = (x: { id: string }) => x.id;

/**
 * Pure reducer: applies one daemon event to a state snapshot.
 * Shared by the UI store and the mock daemon so both always agree.
 * The snapshot holds pending permissions only, so a settled request leaves the list. `lane.conflict` is a warning,
 * not state: the store keeps it (AppState.laneConflicts); here it only refreshes the lane it carries.
 */
export function applyEvent(state: DaemonState, event: Event): DaemonState {
  const s = { ...state, seq: Math.max(state.seq, event.seq) };
  switch (event.type) {
    case "snapshot":
      return event.payload.state;
    case "project.created":
    case "project.updated":
      return { ...s, projects: upsertBy(s.projects, event.payload.project, byId) };
    case "thread.created":
    case "thread.updated":
      return { ...s, threads: upsertBy(s.threads, event.payload.thread, byId) };
    case "thread.status": {
      const { threadId, status } = event.payload;
      return { ...s, threads: s.threads.map((t) => (t.id === threadId ? { ...t, status, updatedAt: event.ts } : t)) };
    }
    case "thread.deleted": {
      const id = event.payload.threadId;
      return {
        ...s,
        // The daemon drops the lane's owner with the thread (lane_owners cascade): the lane becomes unattributed.
        ...(s.lanes ? { lanes: s.lanes.map((l) => (l.threadId === id ? withoutOwner(l) : l)) } : {}),
        threads: s.threads.filter((t) => t.id !== id),
        sessions: s.sessions.filter((x) => x.threadId !== id),
        agents: s.agents.filter((a) => a.threadId !== id),
        statuslines: s.statuslines.filter((x) => x.threadId !== id),
        permissions: s.permissions.filter((p) => p.threadId !== id),
        // The daemon forgets a deleted thread's activity without a thread.activity event.
        ...(s.activities ? { activities: s.activities.filter((a) => a.threadId !== id) } : {}),
      };
    }
    case "session.started":
    case "session.updated":
      return { ...s, sessions: upsertBy(s.sessions, event.payload.session, byId) };
    case "agent.started":
    case "agent.updated":
    case "agent.ended":
      return { ...s, agents: upsertBy(s.agents, event.payload.agent, byId) };
    case "statusline":
      return { ...s, statuslines: upsertBy(s.statuslines, event.payload.statusline, (x) => x.threadId) };
    case "transcript.appended":
      // Transcripts are not part of the snapshot; the store keeps loaded ones separately.
      return s;
    case "permission.requested":
    case "permission.updated": {
      const p = event.payload.permission;
      return p.status === "pending"
        ? { ...s, permissions: upsertBy(s.permissions, p, byId) }
        : { ...s, permissions: s.permissions.filter((x) => x.id !== p.id) };
    }
    case "permission.resolved":
      return { ...s, permissions: s.permissions.filter((x) => x.id !== event.payload.permission.id) };
    // ADR 0003 lanes. Snapshots from older daemons have no `lanes`: start an empty list on the first event.
    case "lane.updated":
    case "lane.conflict":
      return { ...s, lanes: upsertBy(s.lanes ?? [], event.payload.lane, byId) };
    case "lane.removed":
      return { ...s, lanes: (s.lanes ?? []).filter((l) => l.id !== event.payload.laneId) };
    case "project.deleted": {
      // The daemon deletes the project's threads first (thread.deleted each); drop anything left over too.
      const projectId = event.payload.projectId;
      const gone = new Set(s.threads.filter((t) => t.projectId === projectId).map((t) => t.id));
      return {
        ...s,
        projects: s.projects.filter((p) => p.id !== projectId),
        threads: s.threads.filter((t) => !gone.has(t.id)),
        sessions: s.sessions.filter((x) => !gone.has(x.threadId)),
        agents: s.agents.filter((a) => !gone.has(a.threadId)),
        statuslines: s.statuslines.filter((x) => !gone.has(x.threadId)),
        permissions: s.permissions.filter((p) => !gone.has(p.threadId)),
        ...(s.lanes ? { lanes: s.lanes.filter((l) => l.projectId !== projectId) } : {}),
        ...(s.activities ? { activities: s.activities.filter((a) => !gone.has(a.threadId)) } : {}),
      };
    }
    case "thread.activity": {
      const { threadId, activity } = event.payload;
      const rest = (s.activities ?? []).filter((a) => a.threadId !== threadId);
      return { ...s, activities: activity ? [...rest, activity] : rest };
    }
    default:
      // An event type this client does not know (a newer daemon): keep the state.
      return s;
  }
}

function withoutOwner(lane: Lane): Lane {
  const { threadId: _, ...rest } = lane;
  return rest;
}
