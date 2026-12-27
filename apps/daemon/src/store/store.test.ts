import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import { makeAgent, makePermission, makeProject, makeSession, makeStatusline, makeThread, T0 } from "./fixtures";
import { createStore, type SqliteStore } from "./index";
import { SNAPSHOT_ENDED_AGENTS, SNAPSHOT_ENDED_SUBAGENTS } from "./sqlite";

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

let clock: ManualClock;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock(T0 + 1_000);
  store = createStore({ path: ":memory:", clock });
  store.insertProject(makeProject());
});

afterEach(() => store.close());

test("latestPermission: the newest of a thread with one of the statuses, not older than asked", () => {
  store.insertThread(makeThread());
  store.insertThread(makeThread({ id: "thr_b" }));
  const add = (id: string, at: number, status: "pending" | "expired" | "cancelled" | "allowed", threadId = "thr_a") =>
    store.insertPermission(makePermission({ id, threadId, status, createdAt: T0 + at }));
  add("p1", 1, "expired");
  add("p2", 2, "cancelled");
  add("p3", 3, "allowed");
  add("p4", 4, "expired", "thr_b");
  const latest = (since: number) => store.latestPermission("thr_a", ["expired", "cancelled"], T0 + since)?.id;
  expect(latest(0)).toBe("p2");
  expect(latest(2)).toBe("p2");
  expect(latest(3)).toBeUndefined();
});

describe("listThreads without a filter", () => {
  test("is as fresh as getThread after every kind of write, and its threads are the caller's", () => {
    const same = () => {
      const list = store.listThreads();
      expect(list).toEqual(list.map((t) => store.getThread(t.id) as (typeof list)[0]));
      return list;
    };
    store.insertThread(makeThread());
    expect(same()).toHaveLength(1);
    store.activateSession(makeSession());
    expect(same()[0]?.sessionIds).toEqual(["ses_a"]);
    store.markSessionHasMessages("ses_a");
    expect(same()[0]?.resumable).toBe(true);
    store.updateThread("thr_a", { title: "renamed" });
    const mine = same();
    expect(mine[0]?.title).toBe("renamed");
    // Changing the answer does not change the next one.
    (mine[0] as (typeof mine)[0]).title = "mine";
    mine[0]?.sessionIds.push("ses_x");
    mine.length = 0;
    expect(same()[0]).toMatchObject({ title: "renamed", sessionIds: ["ses_a"] });
    store.deleteThread("thr_a");
    expect(same()).toEqual([]);
  });

  test("does not remember what a transaction wrote before it was rolled back", () => {
    store.insertThread(makeThread());
    store.listThreads();
    expect(() =>
      store.transaction(() => {
        store.updateThread("thr_a", { title: "never" });
        expect(store.listThreads()[0]?.title).toBe("never");
        throw new Error("undo");
      }),
    ).toThrow("undo");
    expect(store.listThreads()[0]?.title).toBe("title thr_a");
  });

  test("sees what another connection wrote", () => {
    const path = join(tempDir("store-"), "ccx.db");
    const file = createStore({ path, clock });
    const other = new Database(path);
    try {
      file.insertProject(makeProject());
      file.insertThread(makeThread());
      expect(file.listThreads()[0]?.title).toBe("title thr_a");
      other.run("UPDATE threads SET title = 'theirs'");
      expect(file.listThreads()[0]?.title).toBe("theirs");
    } finally {
      other.close();
      file.close();
    }
  });
});

describe("projects", () => {
  test("insert, get, by repo path, list in creation order", () => {
    store.insertProject(makeProject({ id: "prj_c", createdAt: T0 + 2 }));
    store.insertProject(makeProject({ id: "prj_b", createdAt: T0 + 1, pinned: true }));
    expect(store.getProject("prj_b")).toEqual(makeProject({ id: "prj_b", createdAt: T0 + 1, pinned: true }));
    expect(store.getProjectByRepoPath("/repos/prj_c")?.id).toBe("prj_c");
    expect(store.getProject("nope")).toBeUndefined();
    expect(store.listProjects().map((p) => p.id)).toEqual(["prj_a", "prj_b", "prj_c"]);
  });

  test("duplicate id or repoPath is a conflict", () => {
    expectCcx(() => store.insertProject(makeProject({ repoPath: "/other" })), "conflict");
    expectCcx(() => store.insertProject(makeProject({ id: "prj_z", repoPath: "/repos/prj_a" })), "conflict");
  });

  test("update and not_found", () => {
    expect(store.updateProject("prj_a", { name: "renamed", pinned: true })).toMatchObject({
      name: "renamed",
      pinned: true,
    });
    expect(store.updateProject("prj_a", {}).name).toBe("renamed");
    expectCcx(() => store.updateProject("nope", { name: "x" }), "not_found");
  });

  test("delete refuses while threads exist", () => {
    store.insertThread(makeThread());
    expectCcx(() => store.deleteProject("prj_a"), "conflict");
    store.deleteThread("thr_a");
    expect(store.deleteProject("prj_a")).toBe(true);
    expect(store.deleteProject("prj_a")).toBe(false);
  });
});

describe("threads", () => {
  test("round-trips every field; optional fields stay absent; sessionIds ignored on insert", () => {
    const full = makeThread({
      statusNote: "note",
      activeSessionId: "ses_x",
      forkPointMessageUuid: "m1",
      pinned: true,
      sessionIds: ["ignored"],
    });
    expect(store.insertThread(full)).toEqual({ ...full, sessionIds: [] });
    store.insertThread(makeThread({ id: "thr_b" }));
    const bare = store.getThread("thr_b");
    expect(bare).toEqual(makeThread({ id: "thr_b" }));
    expect(bare && "parentThreadId" in bare).toBe(false);
    expect(bare && "statusNote" in bare).toBe(false);
  });

  test("resumable / canFork follow the active session's messages; lastExit round-trips", () => {
    store.insertThread(makeThread({ id: "thr_r", activeSessionId: "ses_r" }));
    expect(store.getThread("thr_r")).toMatchObject({ resumable: false, canFork: false });
    store.upsertSession(makeSession({ id: "ses_r", threadId: "thr_r" }));
    expect(store.markSessionHasMessages("ses_r")).toBe(true);
    expect(store.markSessionHasMessages("ses_r")).toBe(false);
    expect(store.getThread("thr_r")).toMatchObject({ resumable: true, canFork: true });
    expect(store.listThreads().find((t) => t.id === "thr_r")).toMatchObject({ resumable: true });
    // Re-announcing the session (SessionStart resume) keeps it.
    store.upsertSession(makeSession({ id: "ses_r", threadId: "thr_r", transcriptPath: "/x.jsonl" }));
    expect(store.getSession("ses_r")?.hasMessages).toBe(true);
    const exit = { what: "shell" as const, code: 0, at: 5 };
    expect(store.updateThread("thr_r", { lastExit: exit }).lastExit).toEqual(exit);
    expect(store.updateThread("thr_r", { lastExit: null }).lastExit).toBeUndefined();
  });

  test("insert validates project, parent and self-parent", () => {
    expectCcx(() => store.insertThread(makeThread({ projectId: "nope" })), "not_found");
    expectCcx(() => store.insertThread(makeThread({ parentThreadId: "nope" })), "not_found");
    expectCcx(() => store.insertThread(makeThread({ parentThreadId: "thr_a" })), "bad_request");
    store.insertThread(makeThread());
    expectCcx(() => store.insertThread(makeThread()), "conflict");
  });

  test("update sets updatedAt, null clears, undefined keeps", () => {
    store.insertThread(makeThread({ statusNote: "n", activeSessionId: "s" }));
    clock.advance(5);
    const t = store.updateThread("thr_a", { status: "working", statusNote: null, title: undefined });
    expect(t.status).toBe("working");
    expect(t.title).toBe("title thr_a");
    expect("statusNote" in t).toBe(false);
    expect(t.activeSessionId).toBe("s");
    expect(t.updatedAt).toBe(T0 + 1_005);
    expectCcx(() => store.updateThread("nope", { title: "x" }), "not_found");
    expectCcx(() => store.updateThread("thr_a", { sessionIds: [] } as never), "bad_request");
  });

  test("housekeeping keeps updatedAt; anything else moves it", () => {
    store.insertThread(makeThread());
    clock.advance(5);
    for (const patch of [{ pinned: true }, { title: "x" }, { ports: [3000] }, { title: "y", status: undefined }, {}]) {
      expect(store.updateThread("thr_a", patch).updatedAt).toBe(T0);
    }
    expect(store.getThread("thr_a")).toMatchObject({ pinned: true, title: "y", ports: [3000] });
    const working = store.updateThread("thr_a", { status: "working" }).updatedAt;
    expect(working).toBeGreaterThan(T0);
    clock.advance(5);
    expect(store.updateThread("thr_a", { pinned: false, status: "idle" }).updatedAt).toBeGreaterThan(working);
    expectCcx(() => store.updateThread("nope", {}), "not_found");
  });

  test("filters: project, parent, status", () => {
    store.insertProject(makeProject({ id: "prj_b" }));
    store.insertThread(makeThread({ id: "thr_1", createdAt: T0 + 1 }));
    store.insertThread(makeThread({ id: "thr_2", createdAt: T0 + 2, status: "working" }));
    store.insertThread(makeThread({ id: "thr_3", createdAt: T0 + 3, kind: "fork", parentThreadId: "thr_1" }));
    store.insertThread(makeThread({ id: "thr_4", createdAt: T0 + 4, projectId: "prj_b" }));
    const ids = (ts: { id: string }[]) => ts.map((t) => t.id);
    expect(ids(store.listThreads())).toEqual(["thr_1", "thr_2", "thr_3", "thr_4"]);
    expect(ids(store.listThreads({ projectId: "prj_a" }))).toEqual(["thr_1", "thr_2", "thr_3"]);
    expect(ids(store.listThreads({ parentThreadId: "thr_1" }))).toEqual(["thr_3"]);
    expect(ids(store.listThreads({ status: ["working"] }))).toEqual(["thr_2"]);
    expect(ids(store.listThreads({ status: [] }))).toEqual([]);
    expect(ids(store.listThreads({ projectId: "prj_a", status: ["idle", "working"] }))).toEqual([
      "thr_1",
      "thr_2",
      "thr_3",
    ]);
  });

  test("listThreadsByAttention puts needs_input first", () => {
    store.insertThread(makeThread({ id: "thr_1", createdAt: T0 + 1 }));
    store.insertThread(makeThread({ id: "thr_2", createdAt: T0 + 2, status: "needs_input" }));
    store.insertThread(makeThread({ id: "thr_3", createdAt: T0 + 3, status: "working" }));
    store.insertThread(makeThread({ id: "thr_4", createdAt: T0 + 4, status: "needs_input" }));
    expect(store.listThreadsByAttention({ projectId: "prj_a" }).map((t) => t.id)).toEqual([
      "thr_2",
      "thr_4",
      "thr_1",
      "thr_3",
    ]);
  });

  test("descendants walk the whole fork tree", () => {
    store.insertThread(makeThread({ id: "thr_r", createdAt: T0 }));
    store.insertThread(makeThread({ id: "thr_c1", createdAt: T0 + 1, parentThreadId: "thr_r", kind: "fork" }));
    store.insertThread(makeThread({ id: "thr_c2", createdAt: T0 + 2, parentThreadId: "thr_r", kind: "fork" }));
    store.insertThread(makeThread({ id: "thr_g1", createdAt: T0 + 3, parentThreadId: "thr_c1", kind: "fork" }));
    expect(store.listDescendants("thr_r").map((t) => t.id)).toEqual(["thr_c1", "thr_c2", "thr_g1"]);
    expect(store.listDescendants("thr_g1")).toEqual([]);
  });

  test("delete cascades to owned rows, keeps child forks as roots", () => {
    store.insertThread(makeThread());
    store.insertThread(makeThread({ id: "thr_f", parentThreadId: "thr_a", kind: "fork" }));
    store.upsertSession(makeSession());
    store.upsertAgent(makeAgent());
    store.insertPermission(makePermission());
    store.upsertStatusline(makeStatusline());
    clock.advance(10);
    expect(store.deleteThread("thr_a")).toBe(true);
    expect(store.deleteThread("thr_a")).toBe(false);
    expect(store.getSession("ses_a")).toBeUndefined();
    expect(store.getAgent("toolu_a")).toBeUndefined();
    expect(store.getPermission("prm_a")).toBeUndefined();
    expect(store.getStatusline("thr_a")).toBeUndefined();
    const child = store.getThread("thr_f");
    expect(child?.parentThreadId).toBeUndefined();
    expect(child?.kind).toBe("fork");
    expect(child?.updatedAt).toBe(T0 + 1_010);
  });
});

describe("sessions", () => {
  beforeEach(() => store.insertThread(makeThread()));

  test("sessionIds are derived in start order; upsert replaces", () => {
    store.upsertSession(makeSession({ id: "ses_2", startedAt: T0 + 2 }));
    store.upsertSession(makeSession({ id: "ses_1", startedAt: T0 + 1 }));
    expect(store.getThread("thr_a")?.sessionIds).toEqual(["ses_1", "ses_2"]);
    expect(store.listThreads()[0]?.sessionIds).toEqual(["ses_1", "ses_2"]);
    store.upsertSession(makeSession({ id: "ses_1", startedAt: T0 + 3, source: "clear" }));
    expect(store.getSession("ses_1")?.source).toBe("clear");
    expect(store.getThread("thr_a")?.sessionIds).toEqual(["ses_2", "ses_1"]);
    expect(store.listSessions({ threadId: "thr_a" })).toHaveLength(2);
    expect(store.listSessions({ threadId: "other" })).toEqual([]);
  });

  test("upsertSession does not change activeSessionId; unknown thread is not_found", () => {
    store.upsertSession(makeSession());
    expect(store.getThread("thr_a")?.activeSessionId).toBeUndefined();
    expectCcx(() => store.upsertSession(makeSession({ threadId: "nope" })), "not_found");
  });

  test("activateSession upserts and activates atomically", () => {
    clock.advance(1);
    const t = store.activateSession(makeSession({ id: "ses_9" }));
    expect(t.activeSessionId).toBe("ses_9");
    expect(t.sessionIds).toEqual(["ses_9"]);
    expect(t.updatedAt).toBe(T0 + 1_001);
    expectCcx(() => store.activateSession(makeSession({ id: "ses_x", threadId: "nope" })), "not_found");
    expect(store.getSession("ses_x")).toBeUndefined();
  });
});

describe("createThreadWithSession", () => {
  test("inserts both and activates the session", () => {
    const t = store.createThreadWithSession(makeThread({ id: "thr_n" }), makeSession({ threadId: "thr_n" }));
    expect(t.activeSessionId).toBe("ses_a");
    expect(t.sessionIds).toEqual(["ses_a"]);
  });

  test("rolls back the thread when the session insert fails", () => {
    const bad = makeSession({ threadId: "thr_n", transcriptPath: null as unknown as string });
    expectCcx(() => store.createThreadWithSession(makeThread({ id: "thr_n" }), bad), "bad_request");
    expect(store.getThread("thr_n")).toBeUndefined();
    expect(store.getSession("ses_a")).toBeUndefined();
  });

  test("rejects a session for another thread", () => {
    expectCcx(() => store.createThreadWithSession(makeThread({ id: "thr_n" }), makeSession()), "bad_request");
  });
});

describe("agents", () => {
  beforeEach(() => store.insertThread(makeThread()));

  test("upsert, update, filters", () => {
    store.upsertAgent(makeAgent());
    store.upsertAgent(makeAgent({ id: "toolu_b", kind: "shell", startedAt: T0 + 1, sessionId: "ses_b" }));
    expect(store.listAgents({ sessionId: "ses_b" }).map((a) => a.id)).toEqual(["toolu_b"]);
    expect(store.listAgents({ threadId: "thr_a" })).toHaveLength(2);
    expect(store.listAgents({ status: [] })).toEqual([]);
    const done = store.updateAgent("toolu_a", { status: "done", endedAt: T0 + 9, transcriptPath: "/t.jsonl" });
    expect(done).toMatchObject({ status: "done", endedAt: T0 + 9, transcriptPath: "/t.jsonl" });
    expect(store.listAgents({ status: ["running"] }).map((a) => a.id)).toEqual(["toolu_b"]);
    expectCcx(() => store.updateAgent("nope", { status: "done" }), "not_found");
    expectCcx(() => store.upsertAgent(makeAgent({ id: "x", threadId: "nope" })), "not_found");
  });

  test("markRunningAgentsInterrupted only touches running rows", () => {
    store.upsertAgent(makeAgent({ id: "a1" }));
    store.upsertAgent(makeAgent({ id: "a2", status: "done", endedAt: T0 + 1 }));
    store.upsertAgent(makeAgent({ id: "a3", startedAt: T0 + 2 }));
    const changed = store.markRunningAgentsInterrupted(T0 + 50);
    expect(changed.map((a) => [a.id, a.status, a.endedAt])).toEqual([
      ["a1", "interrupted", T0 + 50],
      ["a3", "interrupted", T0 + 50],
    ]);
    expect(store.getAgent("a2")?.endedAt).toBe(T0 + 1);
    expect(store.markRunningAgentsInterrupted(T0 + 60)).toEqual([]);
  });

  test("the snapshot carries every open agent and only the newest ended ones of each thread and kind", () => {
    store.insertThread(makeThread({ id: "thr_b" }));
    store.upsertAgent(makeAgent({ id: "open", startedAt: T0 }));
    for (let i = 1; i <= 300; i++) {
      const at = { status: "done", startedAt: T0 + i } as const;
      store.upsertAgent(makeAgent({ id: `e${String(i).padStart(3, "0")}`, kind: "subagent", ...at }));
      store.upsertAgent(makeAgent({ id: `s${String(i).padStart(3, "0")}`, kind: "shell", ...at }));
    }
    store.upsertAgent(makeAgent({ id: "other", threadId: "thr_b", status: "done", startedAt: T0 }));
    const ids = store.snapshot(1).agents.map((a) => a.id);
    const agents = ids.filter((id) => /^e\d/.test(id));
    const shells = ids.filter((id) => /^s\d/.test(id));
    expect(ids.slice(0, 2)).toEqual(["open", "other"]);
    expect([agents.length, agents[0], agents.at(-1)]).toEqual([
      SNAPSHOT_ENDED_SUBAGENTS,
      `e${300 - SNAPSHOT_ENDED_SUBAGENTS + 1}`,
      "e300",
    ]);
    expect([shells.length, shells[0], shells.at(-1)]).toEqual([
      SNAPSHOT_ENDED_AGENTS,
      `s${300 - SNAPSHOT_ENDED_AGENTS + 1}`,
      "s300",
    ]);
    expect(store.listAgents({ threadId: "thr_a" })).toHaveLength(601);
  });
});

describe("permissions", () => {
  beforeEach(() => store.insertThread(makeThread()));

  test("asked in the same millisecond: in the order they came", () => {
    for (const id of ["prm_c", "prm_a", "prm_b"]) store.insertPermission(makePermission({ id }));
    expect(store.listPermissions({ status: ["pending"] }).map((x) => x.id)).toEqual(["prm_c", "prm_a", "prm_b"]);
  });

  test("JSON toolInput round-trips; resolve; filters", () => {
    const input = { command: "rm -rf /tmp/x", nested: { a: [1, "two", null] } };
    expect(store.insertPermission(makePermission({ toolInput: input, sessionId: "ses_a" })).toolInput).toEqual(input);
    store.insertPermission(makePermission({ id: "prm_b", createdAt: T0 + 1 }));
    const p = store.updatePermission("prm_a", { status: "denied", resolvedAt: T0 + 5, message: "no" });
    expect(p).toMatchObject({ status: "denied", resolvedAt: T0 + 5, message: "no", sessionId: "ses_a" });
    expect(store.listPermissions({ status: ["pending"] }).map((x) => x.id)).toEqual(["prm_b"]);
    expect(store.listPermissions({ threadId: "thr_a" })).toHaveLength(2);
    expectCcx(() => store.insertPermission(makePermission({ id: "prm_b" })), "conflict");
    expectCcx(() => store.updatePermission("nope", { status: "allowed" }), "not_found");
    expectCcx(() => store.insertPermission(makePermission({ id: "x", toolInput: [] as never })), "bad_request");
  });
});

describe("statusline", () => {
  beforeEach(() => store.insertThread(makeThread()));

  test("one row per thread; latest sample wins; out-of-order samples ignored", () => {
    store.upsertStatusline(makeStatusline({ updatedAt: T0 + 10, model: "opus" }));
    expect(store.upsertStatusline(makeStatusline({ updatedAt: T0 + 20, model: "sonnet" })).model).toBe("sonnet");
    expect(store.upsertStatusline(makeStatusline({ updatedAt: T0 + 15, model: "stale" })).model).toBe("sonnet");
    expect(store.listStatuslines()).toHaveLength(1);
    const minimal = store.upsertStatusline({ threadId: "thr_a", raw: { x: { y: 1 } }, updatedAt: T0 + 30 });
    expect(minimal).toEqual({ threadId: "thr_a", raw: { x: { y: 1 } }, updatedAt: T0 + 30 });
    expectCcx(() => store.upsertStatusline(makeStatusline({ threadId: "nope" })), "not_found");
  });
});

describe("snapshot", () => {
  test("contains everything, permissions pending only", () => {
    store.insertThread(makeThread());
    store.activateSession(makeSession());
    store.upsertAgent(makeAgent());
    store.insertPermission(makePermission());
    store.insertPermission(makePermission({ id: "prm_done", status: "allowed", resolvedAt: T0 }));
    store.upsertStatusline(makeStatusline());
    const snap = store.snapshot(42);
    expect(snap.seq).toBe(42);
    expect(snap.projects).toHaveLength(1);
    expect(snap.threads[0]?.sessionIds).toEqual(["ses_a"]);
    expect(snap.sessions).toHaveLength(1);
    expect(snap.agents).toHaveLength(1);
    expect(snap.permissions.map((p) => p.id)).toEqual(["prm_a"]);
    expect(snap.statuslines).toHaveLength(1);
  });
});

describe("transaction", () => {
  test("rolls back everything on throw; nested calls join the outer transaction", () => {
    expect(() =>
      store.transaction(() => {
        store.insertThread(makeThread());
        store.transaction(() => store.upsertSession(makeSession()));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.getThread("thr_a")).toBeUndefined();
    expect(store.transaction(() => store.insertThread(makeThread()).id)).toBe("thr_a");
  });
});

describe("file database", () => {
  test("WAL mode, 0600 file, persists across reopen, foreign keys enforced per connection", () => {
    const path = join(tempDir("store-"), "nested", "ccx.db");
    const a = createStore({ path, clock });
    expect(a.journalMode).toBe("wal");
    a.insertProject(makeProject());
    a.insertThread(makeThread());
    a.activateSession(makeSession());
    a.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);

    const b = createStore({ path, clock });
    expect(b.getThread("thr_a")?.activeSessionId).toBe("ses_a");
    expect(b.schemaVersion).toBeGreaterThanOrEqual(1);
    b.close();

    const raw = new Database(path);
    expect(raw.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(raw.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    raw.close();
  });
});

test("dismissed sessions survive a restart and are lifted explicitly", () => {
  const path = join(tempDir("store-dismiss-"), "ccx.db");
  const clock = new ManualClock(T0);
  const a = createStore({ path, clock });
  a.dismissSessions(["s-1", "s-2"], 100);
  a.dismissSessions(["s-1"], 200);
  a.close();
  const b = createStore({ path, clock });
  expect(b.sessionDismissedAt("s-1")).toBe(200);
  expect(b.sessionDismissedAt("s-2")).toBe(100);
  b.undismissSession("s-2");
  expect(b.sessionDismissedAt("s-2")).toBeUndefined();
  expect(b.sessionDismissedAt("never")).toBeUndefined();
  b.close();
});
