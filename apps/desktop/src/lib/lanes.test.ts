import type { Lane, Thread } from "@ccx/protocol";
import { describe, expect, it } from "vitest";
import { groupLanes, isLaneId, laneLabel, liveConflictThreads, shortPath, threadCwd } from "./lanes";

const lane = (p: Partial<Lane> & Pick<Lane, "id" | "worktreePath">): Lane => ({
  projectId: "prj_ws",
  repo: "/w/acme/api",
  branch: "feat/x",
  head: "0123456789abcdef0123456789abcdef01234567",
  ...p,
});

const thread = (id: string, status: Thread["status"] = "idle"): Thread => ({
  id,
  projectId: "prj_ws",
  title: id,
  kind: "task",
  tmuxWindow: id,
  status,
  sessionIds: [],
  pinned: false,
  createdAt: 0,
  updatedAt: 0,
});

describe("lanes", () => {
  it("recognises daemon lane ids only", () => {
    expect(isLaneId("lane_0123456789abcdef")).toBe(true);
    expect(isLaneId("lane_0123456789ABCDEF")).toBe(false);
    expect(isLaneId("thr_0123456789abcdef")).toBe(false);
    expect(isLaneId("lane_0123")).toBe(false);
  });

  it("labels lanes as repo @ branch, or the short sha when detached", () => {
    expect(laneLabel(lane({ id: "lane_a", worktreePath: "/w/acme/api/.wt/x" }))).toBe("api @ feat/x");
    expect(laneLabel(lane({ id: "lane_a", worktreePath: "/w/x", branch: "HEAD" }))).toBe("api @ 0123456");
  });

  it("uses cwd, then the worktree (older daemons), for the folder claude runs in", () => {
    expect(threadCwd({ ...thread("a"), cwd: "/w/acme", worktreePath: "/wt/a" })).toBe("/w/acme");
    expect(threadCwd({ ...thread("a"), worktreePath: "/wt/a" })).toBe("/wt/a");
    expect(threadCwd(thread("a"))).toBeUndefined();
    expect(shortPath("/Users/me/code/acme")).toBe("…/code/acme");
    expect(shortPath("/acme")).toBe("/acme");
  });

  it("groups lanes under existing owner threads; the rest are unattributed per project", () => {
    const lanes = [
      lane({ id: "lane_b", worktreePath: "/w/b", threadId: "thr_1" }),
      lane({ id: "lane_a", worktreePath: "/w/a", threadId: "thr_1" }),
      lane({ id: "lane_c", worktreePath: "/w/c", threadId: "thr_gone" }),
      lane({ id: "lane_d", worktreePath: "/w/d" }),
    ];
    const g = groupLanes(lanes, [thread("thr_1")]);
    expect(g.byThread.get("thr_1")?.map((l) => l.id)).toEqual(["lane_a", "lane_b"]);
    expect(g.unattributed.get("prj_ws")?.map((l) => l.id)).toEqual(["lane_c", "lane_d"]);
    expect(groupLanes(undefined, []).byThread.size).toBe(0);
  });

  it("shows a conflict only while two of its threads are still live", () => {
    const threads = [thread("a", "working"), thread("b", "idle"), thread("c", "exited")];
    expect(liveConflictThreads(["a", "b"], threads).map((t) => t.id)).toEqual(["a", "b"]);
    expect(liveConflictThreads(["a", "c"], threads)).toEqual([]);
    expect(liveConflictThreads(["a", "gone"], threads)).toEqual([]);
    expect(liveConflictThreads(undefined, threads)).toEqual([]);
  });
});
