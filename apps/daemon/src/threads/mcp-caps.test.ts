import { describe, expect, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { MemoryAuditLog } from "../permissions/audit";
import { McpSpawnGuard, type McpSpawnLimits } from "./mcp-caps";

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "prj_1",
    title: id,
    kind: "task",
    worktreePath: `/tmp/${id}`,
    branch: `ccx/${id}`,
    tmuxWindow: id,
    status: "idle",
    sessionIds: [],
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  };
}

function setup(limits: Partial<McpSpawnLimits> = {}) {
  const rows = new Map<string, Thread>([["root", thread("root")]]);
  const store = {
    getThread: (id: string) => rows.get(id),
    listThreads: () => [...rows.values()],
  };
  const clock = new ManualClock(1_000_000);
  const audit = new MemoryAuditLog();
  const guard = new McpSpawnGuard({ store, clock, audit, limits: { perParentIntervalMs: 0, ...limits } });
  const add = (id: string, spawnedBy: string, extra: Partial<Thread> = {}) =>
    rows.set(id, thread(id, { spawnedBy, ...extra }));
  return { rows, clock, audit, guard, add };
}

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof CcxError ? `${err.code}: ${err.message}` : String(err);
  }
};

describe("McpSpawnGuard (ADR 0002 D17, C25–C27 baseline)", () => {
  test("admits a spawn, logs the prompt in full, and releases its in-flight slot", () => {
    const { guard, audit } = setup();
    const release = guard.admit("root", { op: "thread", projectId: "prj_1", prompt: "do x\nthen y" });
    release();
    release();
    expect(audit.entries).toMatchObject([{ kind: "mcp.spawn", threadId: "root", prompt: "do x\nthen y", depth: 1 }]);
  });

  test("unknown or unmanaged caller → forbidden", () => {
    const { guard, rows } = setup();
    expect(code(() => guard.admit("nope", { op: "thread", projectId: "prj_1" }))).toStartWith("forbidden");
    rows.set("u", thread("u", { unmanaged: true }));
    expect(code(() => guard.admit("u", { op: "thread", projectId: "prj_1" }))).toStartWith("forbidden");
  });

  test("H3: a raw repoPath is refused; spawn_fork may only fork the caller", () => {
    const { guard, rows } = setup();
    rows.set("other", thread("other"));
    expect(code(() => guard.admit("root", { op: "thread", repoPath: "/etc" }))).toStartWith("bad_request");
    expect(code(() => guard.admit("root", { op: "fork", forkOf: "other" }))).toStartWith("forbidden");
    expect(code(() => guard.admit("root", { op: "fork", forkOf: "root" }))).toBeUndefined();
  });

  test("prompt over 8 KiB → bad_request", () => {
    const { guard } = setup();
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p", prompt: "x".repeat(8193) }))).toStartWith(
      "bad_request",
    );
  });

  test("depth 4 through MCP ancestry → denied", () => {
    const { guard, add } = setup();
    add("d1", "root");
    add("d2", "d1");
    add("d3", "d2");
    expect(code(() => guard.admit("d2", { op: "thread", projectId: "p" }))).toBeUndefined(); // → depth 3
    expect(code(() => guard.admit("d3", { op: "thread", projectId: "p" }))).toContain("depth 4");
  });

  test("5th live child of one parent → denied; done/failed children do not count", () => {
    const { guard, add } = setup();
    for (const id of ["c1", "c2", "c3", "c4"]) add(id, "root");
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toContain("cap reached");
    add("c4", "root", { status: "done" });
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toBeUndefined();
  });

  test("in-flight spawns count toward the caps until released", () => {
    const { guard } = setup({ maxChildrenPerParent: 2 });
    const r1 = guard.admit("root", { op: "thread", projectId: "p" });
    guard.admit("root", { op: "thread", projectId: "p" });
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toContain("cap reached");
    r1();
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toBeUndefined();
  });

  test("21st live MCP-spawned thread → denied", () => {
    const { guard, add, rows } = setup({ maxChildrenPerParent: 100 });
    for (let i = 0; i < 20; i++) add(`s${i}`, "root");
    rows.set("user2", thread("user2"));
    expect(code(() => guard.admit("user2", { op: "thread", projectId: "p" }))).toContain("20 live threads");
  });

  test("rate: 2 spawns within 20 s from one parent → second denied; 10 per hour overall", () => {
    const { guard, clock, rows, audit } = setup({ perParentIntervalMs: 20_000 });
    guard.admit("root", { op: "thread", projectId: "p" })();
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toContain("per 20 s");
    clock.advance(20_000);
    expect(code(() => guard.admit("root", { op: "thread", projectId: "p" }))).toBeUndefined();
    for (let i = 0; i < 8; i++) {
      rows.set(`u${i}`, thread(`u${i}`));
      guard.admit(`u${i}`, { op: "thread", projectId: "p" })();
    }
    rows.set("late", thread("late"));
    expect(code(() => guard.admit("late", { op: "thread", projectId: "p" }))).toContain("per hour");
    clock.advance(60 * 60 * 1000);
    expect(code(() => guard.admit("late", { op: "thread", projectId: "p" }))).toBeUndefined();
    expect(audit.kinds().filter((k) => k === "mcp.denied")).toHaveLength(2);
  });
});
