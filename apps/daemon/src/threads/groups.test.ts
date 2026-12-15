/** Thread groups through DaemonThreadService (store + events); nothing here starts tmux or git. */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import type { WorktreeManager } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread, T0 } from "../store/fixtures";
import { DaemonThreadService, type ThreadTmux } from "./service";

let clock: ManualClock;
let store: SqliteStore;
let events: BusEvent[];
let svc: DaemonThreadService;

beforeEach(() => {
  clock = new ManualClock(T0 + 1_000);
  store = createStore({ path: ":memory:", clock });
  const bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = new DaemonThreadService({
    store,
    bus,
    clock,
    ids: createIdProvider({ clock }),
    tmux: {} as ThreadTmux,
    worktrees: {} as WorktreeManager,
    launch: { claudeBin: "/bin/false", daemonUrl: "http://127.0.0.1:1", home: "/tmp" },
    trustProbe: false,
  });
  store.insertProject(makeProject());
  store.insertProject(makeProject({ id: "prj_b", createdAt: T0 + 1 }));
});

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CcxError ? err.code : `unexpected ${String(err)}`;
  }
  return undefined;
}

/** `type id` of each event since the last call, e.g. "group.updated grp_…" / "thread.updated thr_a". */
function drain(): string[] {
  const out = events.map((e) => {
    const p = e.payload as { group?: { id: string }; thread?: Thread; groupId?: string };
    return `${e.type} ${p.group?.id ?? p.thread?.id ?? p.groupId ?? ""}`;
  });
  events.length = 0;
  return out;
}

/** A root thread with a fork and a fork of the fork, plus an unrelated thread. */
function tree(): void {
  store.insertThread(makeThread());
  store.insertThread(makeThread({ id: "thr_f", kind: "fork", parentThreadId: "thr_a" }));
  store.insertThread(makeThread({ id: "thr_g", kind: "fork", parentThreadId: "thr_f" }));
  store.insertThread(makeThread({ id: "thr_x" }));
}

const groupOf = (id: string) => store.getThread(id)?.groupId;

describe("groups", () => {
  test("create: last in order, palette colors in turn, names single-line and unique per project", () => {
    const a = svc.createGroup("prj_a", { name: "  Auth  " });
    const b = svc.createGroup("prj_a", { name: "Billing", color: "violet" });
    const c = svc.createGroup("prj_a", { name: "Cart" });
    expect([a, b, c].map((g) => [g.name, g.color, g.order, g.collapsed])).toEqual([
      ["Auth", "violet", 0, false],
      ["Billing", "violet", 1, false],
      ["Cart", "pink", 2, false],
    ]);
    expect(a.id).toMatch(/^grp_/);
    expect(drain()).toEqual([`group.created ${a.id}`, `group.created ${b.id}`, `group.created ${c.id}`]);
    expect(code(() => svc.createGroup("prj_a", { name: "auth" }))).toBe("conflict");
    expect(code(() => svc.createGroup("prj_a", { name: " \t " }))).toBe("bad_request");
    expect(code(() => svc.createGroup("prj_nope", { name: "x" }))).toBe("not_found");
    // Another project may reuse the name.
    expect(svc.createGroup("prj_b", { name: "Auth" }).order).toBe(0);
    expect(svc.listGroups("prj_a").groups.map((g) => g.name)).toEqual(["Auth", "Billing", "Cart"]);
    expect(code(() => svc.listGroups("prj_nope"))).toBe("not_found");
  });

  test("update: rename, recolor, collapse; a no-op publishes nothing", () => {
    const a = svc.createGroup("prj_a", { name: "Auth" });
    svc.createGroup("prj_a", { name: "Billing" });
    drain();
    expect(svc.updateGroup(a.id, { name: "Login", color: "teal", collapsed: true })).toMatchObject({
      name: "Login",
      color: "teal",
      collapsed: true,
    });
    expect(drain()).toEqual([`group.updated ${a.id}`]);
    expect(svc.updateGroup(a.id, { name: "Login", collapsed: true, order: 0 })).toMatchObject({ name: "Login" });
    expect(drain()).toEqual([]);
    // Renaming to its own name in another case is allowed; to another group's name is not.
    expect(svc.updateGroup(a.id, { name: "LOGIN" }).name).toBe("LOGIN");
    expect(code(() => svc.updateGroup(a.id, { name: "billing" }))).toBe("conflict");
    expect(code(() => svc.updateGroup("grp_nope", { collapsed: true }))).toBe("not_found");
  });

  test("reorder: the moved group and every shifted one get group.updated; order stays 0..n-1", () => {
    const a = svc.createGroup("prj_a", { name: "A" });
    const b = svc.createGroup("prj_a", { name: "B" });
    const c = svc.createGroup("prj_a", { name: "C" });
    drain();
    expect(svc.updateGroup(c.id, { order: 0 }).order).toBe(0);
    expect(drain()).toEqual([`group.updated ${c.id}`, `group.updated ${a.id}`, `group.updated ${b.id}`]);
    expect(svc.listGroups("prj_a").groups.map((g) => [g.name, g.order])).toEqual([
      ["C", 0],
      ["A", 1],
      ["B", 2],
    ]);
    // Past the end: last.
    svc.updateGroup(c.id, { order: 99 });
    expect(svc.listGroups("prj_a").groups.map((g) => g.name)).toEqual(["A", "B", "C"]);
  });

  test("delete: threads are ungrouped (never deleted), then group.deleted, then the gap closes", () => {
    tree();
    const a = svc.createGroup("prj_a", { name: "A" });
    const b = svc.createGroup("prj_a", { name: "B" });
    svc.updateThread("thr_a", { groupId: a.id });
    drain();
    expect(svc.deleteGroup(a.id)).toEqual({
      groupId: a.id,
      projectId: "prj_a",
      threadIds: ["thr_a", "thr_f", "thr_g"],
    });
    expect(drain()).toEqual([
      "thread.updated thr_a",
      "thread.updated thr_f",
      "thread.updated thr_g",
      `group.deleted ${a.id}`,
      `group.updated ${b.id}`,
    ]);
    expect(store.listThreads().map((t) => t.groupId)).toEqual([undefined, undefined, undefined, undefined]);
    expect(svc.listGroups("prj_a").groups).toEqual([{ ...b, order: 0 }]);
    expect(code(() => svc.deleteGroup(a.id))).toBe("not_found");
  });

  test("moving a thread moves its root's whole tree; forks follow; each changed thread gets thread.updated", () => {
    tree();
    const a = svc.createGroup("prj_a", { name: "A" });
    const b = svc.createGroup("prj_a", { name: "B" });
    drain();
    expect(svc.updateThread("thr_a", { groupId: a.id }).groupId).toBe(a.id);
    expect(drain().sort()).toEqual(["thread.updated thr_a", "thread.updated thr_f", "thread.updated thr_g"]);
    expect(groupOf("thr_x")).toBeUndefined();
    // From a fork: the root's tree moves.
    expect(svc.updateThread("thr_g", { groupId: b.id }).groupId).toBe(b.id);
    expect([groupOf("thr_a"), groupOf("thr_f")]).toEqual([b.id, b.id]);
    expect(drain()[0]).toBe("thread.updated thr_g");
    // Already there: the thread is answered, nothing is published.
    expect(svc.updateThread("thr_a", { groupId: b.id }).groupId).toBe(b.id);
    expect(drain()).toEqual([]);
    // null ungroups the tree.
    svc.updateThread("thr_f", { groupId: null });
    expect([groupOf("thr_a"), groupOf("thr_f"), groupOf("thr_g")]).toEqual([undefined, undefined, undefined]);
  });

  test("a group of another project (or an unknown one) is refused and nothing changes", () => {
    tree();
    const other = svc.createGroup("prj_b", { name: "Elsewhere" });
    drain();
    expect(code(() => svc.updateThread("thr_a", { title: "Renamed", groupId: other.id }))).toBe("bad_request");
    expect(code(() => svc.updateThread("thr_a", { groupId: "grp_nope" }))).toBe("bad_request");
    expect(store.getThread("thr_a")).toMatchObject({ title: "title thr_a" });
    expect(groupOf("thr_a")).toBeUndefined();
    expect(drain()).toEqual([]);
  });

  test("nesting a thread under another puts it (and what is below it) in that tree's group", () => {
    tree();
    const a = svc.createGroup("prj_a", { name: "A" });
    svc.updateThread("thr_a", { groupId: a.id });
    store.insertThread(makeThread({ id: "thr_y", kind: "fork", parentThreadId: "thr_x" }));
    drain();
    svc.updateThread("thr_x", { parentThreadId: "thr_g" });
    expect([groupOf("thr_x"), groupOf("thr_y")]).toEqual([a.id, a.id]);
    expect(drain()).toEqual(["thread.updated thr_x", "thread.updated thr_y"]);
    // Back to the top level: it keeps the group it is in.
    svc.updateThread("thr_x", { parentThreadId: null });
    expect(groupOf("thr_x")).toBe(a.id);
  });

  test("snapshot carries the groups; deleting the project removes them", async () => {
    const a = svc.createGroup("prj_b", { name: "A" });
    expect(svc.snapshot().groups).toEqual([a]);
    await svc.deleteProject("prj_b", { force: false });
    expect(svc.snapshot().groups).toEqual([]);
    expect(store.getGroup(a.id)).toBeUndefined();
  });
});
