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
