import type { Event, Lane } from "@ccx/protocol";
import { describe, expect, it } from "vitest";
import { applyEvent, emptyState } from "./reduce";

const lane: Lane = {
  id: "lane_0123456789abcdef",
  projectId: "prj_ws",
  repo: "/w/acme/api",
  branch: "feat/x",
  head: "abc",
  worktreePath: "/w/acme/api/.wt/x",
  threadId: "thr_1",
};

describe("applyEvent lanes (ADR 0003)", () => {
  it("upserts lanes from lane.updated / lane.conflict and drops them on lane.removed", () => {
    // Snapshot from a daemon before ADR 0003: no `lanes` at all.
    const { lanes: _, ...old } = emptyState();
    let s = applyEvent(old, { type: "lane.updated", seq: 1, ts: 1, payload: { lane } });
    expect(s.lanes).toEqual([lane]);
    s = applyEvent(s, {
      type: "lane.conflict",
      seq: 2,
      ts: 2,
      payload: { lane: { ...lane, dirty: true }, threadIds: ["thr_1", "thr_2"] },
    });
    expect(s.lanes).toEqual([{ ...lane, dirty: true }]);
    s = applyEvent(s, { type: "lane.removed", seq: 3, ts: 3, payload: { laneId: lane.id, projectId: "prj_ws" } });
    expect(s.lanes).toEqual([]);
    expect(s.seq).toBe(3);
  });

  it("unattributes a deleted thread's lanes", () => {
    const s0 = { ...emptyState(), lanes: [lane] };
    const e: Event = { type: "thread.deleted", seq: 1, ts: 1, payload: { threadId: "thr_1" } };
    expect(applyEvent(s0, e).lanes?.[0]?.threadId).toBeUndefined();
  });
});

describe("applyEvent: project.deleted, thread.activity, unknown events", () => {
  const base = () => ({
    ...emptyState(),
    projects: [{ id: "prj_1", name: "p", repoPath: "/r", createdAt: 1, pinned: false }],
    threads: [
      {
        id: "thr_1",
        projectId: "prj_1",
        title: "t",
        kind: "task" as const,
        cwd: "/r",
        tmuxWindow: "thr_1",
        status: "idle" as const,
        sessionIds: [],
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    lanes: [lane],
  });

  it("project.deleted removes the project and anything still attached to it", () => {
    const s = applyEvent(base() as never, { type: "project.deleted", seq: 5, ts: 5, payload: { projectId: "prj_1" } });
    expect(s.projects).toEqual([]);
    expect(s.threads).toEqual([]);
    expect(s.seq).toBe(5);
  });

  it("thread.activity sets and clears the thread's working indicator", () => {
    const activity = { threadId: "thr_1", state: "working" as const, verb: "Brewing", text: "✶ Brewing…", updatedAt: 2 };
    let s = applyEvent(base() as never, { type: "thread.activity", seq: 6, ts: 6, payload: { threadId: "thr_1", activity } });
    expect(s.activities).toEqual([activity]);
    s = applyEvent(s, { type: "thread.activity", seq: 7, ts: 7, payload: { threadId: "thr_1" } });
    expect(s.activities).toEqual([]);
  });

  it("a deleted working thread leaves no activity behind (the daemon's order: thread.deleted, then project.deleted)", () => {
    const activity = { threadId: "thr_1", state: "working" as const, verb: "Brewing", text: "✶ Brewing…", updatedAt: 2 };
    let s = applyEvent(base() as never, { type: "thread.activity", seq: 6, ts: 6, payload: { threadId: "thr_1", activity } });
    s = applyEvent(s, { type: "thread.deleted", seq: 7, ts: 7, payload: { threadId: "thr_1" } });
    expect(s.activities).toEqual([]);
    s = applyEvent(s, { type: "project.deleted", seq: 8, ts: 8, payload: { projectId: "prj_1" } });
    expect(s.activities).toEqual([]);
    expect(s.threads).toEqual([]);
  });

  it("an unknown (future) event keeps the state instead of returning undefined", () => {
    const before = base() as never;
    const s = applyEvent(before, { type: "thread.someday", seq: 9, ts: 9, payload: {} } as unknown as Event);
    expect(s).toBeDefined();
    expect(s.threads).toHaveLength(1);
    expect(s.seq).toBe(9);
  });
});
