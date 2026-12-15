import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ThreadGroup } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { makeProject, makeThread, T0 } from "./fixtures";
import { createStore, type SqliteStore } from "./index";

function expectCcx(fn: () => unknown, code: CcxError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CcxError);
  expect((caught as CcxError).code).toBe(code);
}

function makeGroup(over: Partial<ThreadGroup> = {}): ThreadGroup {
  return {
    id: "grp_a",
    projectId: "prj_a",
    name: "A",
    color: "violet",
    order: 0,
    collapsed: false,
    createdAt: T0,
    ...over,
  };
}

let clock: ManualClock;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock(T0 + 1_000);
  store = createStore({ path: ":memory:", clock });
  store.insertProject(makeProject());
  store.insertProject(makeProject({ id: "prj_b", createdAt: T0 + 1 }));
});

afterEach(() => store.close());

const group = (id: string) => store.getThread(id)?.groupId;

describe("thread groups", () => {
  test("insert, get, list by order, update, reorder", () => {
    store.insertGroup(makeGroup({ id: "grp_b", name: "B", order: 1 }));
    store.insertGroup(makeGroup());
    store.insertGroup(makeGroup({ id: "grp_x", projectId: "prj_b", name: "X" }));
    expect(store.getGroup("grp_a")).toEqual(makeGroup());
    expect(store.listGroups("prj_a").map((g) => g.id)).toEqual(["grp_a", "grp_b"]);
    expect(store.listGroups().map((g) => g.id)).toEqual(["grp_a", "grp_b", "grp_x"]);
    expect(store.updateGroup("grp_a", { name: "Auth", color: "teal", collapsed: true })).toMatchObject({
      name: "Auth",
      color: "teal",
      collapsed: true,
    });
    expect(store.reorderGroups("prj_a", ["grp_b", "grp_a"]).map((g) => [g.id, g.order])).toEqual([
      ["grp_b", 0],
      ["grp_a", 1],
    ]);
    // Unchanged positions are not reported; another project's group is never touched.
    expect(store.reorderGroups("prj_a", ["grp_b", "grp_a"])).toEqual([]);
    expect(store.reorderGroups("prj_a", ["grp_x"])).toEqual([]);
    expectCcx(() => store.updateGroup("nope", { name: "x" }), "not_found");
    expectCcx(() => store.insertGroup(makeGroup({ id: "grp_z", projectId: "nope" })), "not_found");
  });

  test("a new root takes the group asked for; a nested thread takes its tree's group", () => {
    store.insertGroup(makeGroup());
    store.insertThread(makeThread({ groupId: "grp_a" }));
    store.insertThread(makeThread({ id: "thr_f", kind: "fork", parentThreadId: "thr_a", groupId: undefined }));
    store.insertThread(makeThread({ id: "thr_g", kind: "fork", parentThreadId: "thr_f" }));
    expect([group("thr_a"), group("thr_f"), group("thr_g")]).toEqual(["grp_a", "grp_a", "grp_a"]);
    // Another project's group is refused.
    store.insertGroup(makeGroup({ id: "grp_x", projectId: "prj_b" }));
    expectCcx(() => store.insertThread(makeThread({ id: "thr_x", groupId: "grp_x" })), "bad_request");
  });

  test("setThreadGroup moves the whole tree of the root, from any thread in it", () => {
    store.insertGroup(makeGroup());
    store.insertGroup(makeGroup({ id: "grp_b", order: 1 }));
    store.insertThread(makeThread());
    store.insertThread(makeThread({ id: "thr_f", kind: "fork", parentThreadId: "thr_a" }));
    store.insertThread(makeThread({ id: "thr_g", kind: "fork", parentThreadId: "thr_f" }));
    store.insertThread(makeThread({ id: "thr_other" }));
    clock.set(T0 + 5_000);
    const moved = store.setThreadGroup("thr_a", "grp_a");
    expect(moved.map((t) => t.id).sort()).toEqual(["thr_a", "thr_f", "thr_g"]);
    expect(moved.every((t) => t.groupId === "grp_a" && t.updatedAt === T0 + 5_000)).toBe(true);
    expect(group("thr_other")).toBeUndefined();
    // Moving a fork moves its root's tree.
    expect(
      store
        .setThreadGroup("thr_g", "grp_b")
        .map((t) => t.id)
        .sort(),
    ).toEqual(["thr_a", "thr_f", "thr_g"]);
    expect(group("thr_a")).toBe("grp_b");
    // Same group again: nothing changes.
    expect(store.setThreadGroup("thr_f", "grp_b")).toEqual([]);
    expect(store.setThreadGroup("thr_a", null).map((t) => t.groupId)).toEqual([undefined, undefined, undefined]);
    store.insertGroup(makeGroup({ id: "grp_x", projectId: "prj_b" }));
    expectCcx(() => store.setThreadGroup("thr_a", "grp_x"), "bad_request");
    expectCcx(() => store.setThreadGroup("thr_a", "nope"), "not_found");
    expectCcx(() => store.setThreadGroup("nope", "grp_a"), "not_found");
  });

  test("re-nesting joins the new tree's group; un-nesting keeps the group; children of a deleted root keep it", () => {
    store.insertGroup(makeGroup());
    store.insertThread(makeThread({ groupId: "grp_a" }));
    store.insertThread(makeThread({ id: "thr_b" }));
    store.insertThread(makeThread({ id: "thr_c", kind: "fork", parentThreadId: "thr_b" }));
    store.updateThread("thr_b", { parentThreadId: "thr_a" });
    expect([group("thr_b"), group("thr_c")]).toEqual(["grp_a", "grp_a"]);
    store.updateThread("thr_b", { parentThreadId: null, userDetached: true });
    expect([group("thr_b"), group("thr_c")]).toEqual(["grp_a", "grp_a"]);
    store.updateThread("thr_b", { parentThreadId: "thr_a" });
    store.deleteThread("thr_a");
    expect(store.getThread("thr_b")).toMatchObject({ groupId: "grp_a" });
    expect(store.getThread("thr_b")?.parentThreadId).toBeUndefined();
  });

  test("deleteGroup ungroups its threads; deleting the project removes its groups", () => {
    store.insertGroup(makeGroup());
    store.insertThread(makeThread({ groupId: "grp_a" }));
    store.insertThread(makeThread({ id: "thr_f", kind: "fork", parentThreadId: "thr_a" }));
    clock.set(T0 + 9_000);
    expect(store.deleteGroup("grp_a")).toEqual(["thr_a", "thr_f"]);
    expect(store.getThread("thr_f")).toMatchObject({ updatedAt: T0 + 9_000 });
    expect(group("thr_f")).toBeUndefined();
    expect(store.deleteGroup("grp_a")).toBeUndefined();
    store.insertGroup(makeGroup({ id: "grp_x", projectId: "prj_b" }));
    store.deleteProject("prj_b");
    expect(store.getGroup("grp_x")).toBeUndefined();
  });

  test("snapshot carries every group", () => {
    store.insertGroup(makeGroup());
    expect(store.snapshot(1).groups).toEqual([makeGroup()]);
  });
});
