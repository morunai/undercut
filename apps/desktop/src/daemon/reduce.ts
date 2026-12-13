import type { DaemonEvent, DaemonState } from "@/protocol/types";

export const emptyState = (): DaemonState => ({
  projects: [],
  threads: [],
  agents: [],
  statuslines: [],
  permissions: [],
});

function upsertBy<T>(list: T[], item: T, key: (x: T) => string): T[] {
  const id = key(item);
  const idx = list.findIndex((x) => key(x) === id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

/**
 * Pure reducer: applies one daemon event to a state snapshot.
 * Shared by the UI store and the mock daemon so both always agree.
 */
export function applyEvent(state: DaemonState, event: DaemonEvent): DaemonState {
  switch (event.type) {
    case "project.upserted":
      return { ...state, projects: upsertBy(state.projects, event.payload.project, (p) => p.id) };
    case "thread.upserted":
      return { ...state, threads: upsertBy(state.threads, event.payload.thread, (t) => t.id) };
    case "thread.deleted":
      return {
        ...state,
        threads: state.threads.filter((t) => t.id !== event.threadId),
        agents: state.agents.filter((a) => a.threadId !== event.threadId),
        statuslines: state.statuslines.filter((s) => s.threadId !== event.threadId),
        permissions: state.permissions.filter((p) => p.threadId !== event.threadId),
      };
    case "agent.upserted":
      return { ...state, agents: upsertBy(state.agents, event.payload.agent, (a) => a.id) };
    case "agent.message":
      // Transcripts are not part of the snapshot; consumers that care listen for this event.
      return state;
    case "statusline":
      return {
        ...state,
        statuslines: upsertBy(state.statuslines, event.payload.statusline, (s) => s.threadId),
      };
    case "permission.requested":
      return {
        ...state,
        permissions: upsertBy(state.permissions, event.payload.permission, (p) => p.id),
      };
    case "permission.resolved":
      return {
        ...state,
        permissions: state.permissions.filter((p) => p.id !== event.payload.permissionId),
      };
  }
}
