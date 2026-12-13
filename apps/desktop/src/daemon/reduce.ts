import type { Event } from "@ccx/protocol";
import type { DaemonState } from "./client";

export const emptyState = (): DaemonState => ({
  projects: [],
  threads: [],
  sessions: [],
  agents: [],
  statuslines: [],
  permissions: [],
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
 * The snapshot holds pending permissions only, so a settled request leaves the list.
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
        threads: s.threads.filter((t) => t.id !== id),
        sessions: s.sessions.filter((x) => x.threadId !== id),
        agents: s.agents.filter((a) => a.threadId !== id),
        statuslines: s.statuslines.filter((x) => x.threadId !== id),
        permissions: s.permissions.filter((p) => p.threadId !== id),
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
  }
}
