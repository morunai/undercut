import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import type { DaemonEvent } from "@/protocol/types";
import type { ConnectionState } from "./client";
import { MockDaemonClient } from "./mock";
import { SEED_IDS } from "./mock-seed";

const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

describe("MockDaemonClient", () => {
  let clock = T0;
  const now = () => clock;

  beforeEach(() => {
    clock = T0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Resolves a mock call (they all have simulated latency). */
  async function settle<T>(p: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(100);
    return p;
  }

  it("seeds 2 projects and 5 threads including a nested fork", async () => {
    const client = new MockDaemonClient({ now });
    const state = await settle(client.getState());
    expect(state.projects).toHaveLength(2);
    expect(state.threads).toHaveLength(5);

    const undercut = buildProjectTree(state.projects, state.threads).find((g) => g.project.id === SEED_IDS.undercut);
    const flat = flattenTree(undercut?.roots ?? []).map((r) => [r.thread.id, r.depth]);
    expect(flat).toEqual([
      [SEED_IDS.featAuth, 0],
      [SEED_IDS.tryRedis, 1],
      [SEED_IDS.redisCluster, 2],
    ]);
    expect(state.agents.some((a) => a.kind === "shell" && a.status === "running")).toBe(true);
    expect(state.statuslines).toHaveLength(5);
  });

  it("returns snapshots that callers cannot mutate", async () => {
    const client = new MockDaemonClient({ now });
    const s = await settle(client.getState());
    s.threads.length = 0;
    expect(client.peek().threads).toHaveLength(5);
  });

  it("cycles the main thread working → needs_input → idle → working", () => {
    const client = new MockDaemonClient({ now });
    const seen: string[] = [];
    client.subscribe((e) => {
      if (e.type === "thread.upserted" && e.threadId === SEED_IDS.featAuth) seen.push(e.payload.thread.status);
    });
    for (let i = 0; i < 6; i++) client.tick();
    expect(seen).toEqual(["needs_input", "idle", "working"]);
  });

  it("spawns subagents that stream transcript messages and then finish", async () => {
    const client = new MockDaemonClient({ now });
    const events: DaemonEvent[] = [];
    client.subscribe((e) => events.push(e));

    for (let i = 0; i < 3; i++) client.tick();
    const spawned = events.find((e) => e.type === "agent.upserted" && e.payload.agent.id === "toolu_sim_1");
    expect(spawned).toBeDefined();
    expect(client.peek().agents.find((a) => a.id === "toolu_sim_1")?.status).toBe("running");

    for (let i = 0; i < 12; i++) client.tick();
    const messages = events.filter((e) => e.type === "agent.message" && e.payload.agentId === "toolu_sim_1");
    expect(messages.length).toBeGreaterThan(0);
    expect(client.peek().agents.find((a) => a.id === "toolu_sim_1")?.status).toBe("done");

    const transcript = await settle(client.getAgentTranscript("toolu_sim_1"));
    expect(transcript.map((m) => m.type)).toContain("tool_use");
  });

  it("ticks statuslines of working threads only", () => {
    const client = new MockDaemonClient({ now });
    const before = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.featAuth);
    const idleBefore = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.fixCart);
    client.tick();
    const after = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.featAuth);
    expect(after?.contextPct).toBe((before?.contextPct ?? 0) + 1);
    expect(after?.costUsd).toBeGreaterThan(before?.costUsd ?? 0);
    expect(client.peek().statuslines.find((s) => s.threadId === SEED_IDS.fixCart)).toEqual(idleBefore);
  });

  it("creates threads and nested forks", async () => {
    const client = new MockDaemonClient({ now });
    const t = await settle(client.createThread({ projectId: SEED_IDS.storefront, title: "perf pass" }));
    expect(t).toMatchObject({ projectId: SEED_IDS.storefront, title: "perf pass", kind: "issue", status: "idle" });

    const f = await settle(client.fork(t.id, { title: "try memo" }));
    expect(f).toMatchObject({ kind: "fork", parentThreadId: t.id, projectId: SEED_IDS.storefront });
    expect(f.forkPointMessageIndex).toBeGreaterThan(0);
    expect(client.peek().threads).toHaveLength(7);
    expect(client.peek().statuslines.some((s) => s.threadId === f.id)).toBe(true);
  });

  it("rejects unknown projects and threads", async () => {
    const client = new MockDaemonClient({ now });
    const a = expect(client.createThread({ projectId: "nope" })).rejects.toThrow(/unknown project/);
    const b = expect(client.fork("nope")).rejects.toThrow(/unknown thread/);
    await vi.advanceTimersByTimeAsync(100);
    await a;
    await b;
  });

  it("re-parents forks when their parent is deleted", async () => {
    const client = new MockDaemonClient({ now });
    await settle(client.deleteThread(SEED_IDS.tryRedis));
    const threads = client.peek().threads;
    expect(threads.find((t) => t.id === SEED_IDS.tryRedis)).toBeUndefined();
    expect(threads.find((t) => t.id === SEED_IDS.redisCluster)?.parentThreadId).toBe(SEED_IDS.featAuth);
    expect(client.peek().permissions.some((p) => p.threadId === SEED_IDS.tryRedis)).toBe(false);
  });

  it("prompt sets the thread working; resolving a permission clears it", async () => {
    const client = new MockDaemonClient({ now });
    await settle(client.prompt(SEED_IDS.fixCart, "ship it"));
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.fixCart)?.status).toBe("working");

    await settle(client.resolvePermission("perm_1", "deny"));
    expect(client.peek().permissions).toHaveLength(0);
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.tryRedis)?.status).toBe("idle");
  });

  it("escalates an outage from reconnecting to down and recovers on reconnect", async () => {
    const client = new MockDaemonClient({ now });
    const states: ConnectionState["status"][] = [];
    client.onConnectionChange((s) => states.push(s.status));

    client.simulateOutage();
    await vi.advanceTimersByTimeAsync(1_000 + 2_000);
    expect(states).toEqual(["reconnecting", "reconnecting", "down"]);

    // No simulation progress while disconnected.
    const before = client.peek();
    client.tick();
    expect(client.peek()).toBe(before);

    client.reconnect();
    expect(client.connection().status).toBe("open");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.at(-1)).toBe("open");
  });

  it("starts down when asked and supports an empty seed", async () => {
    expect(new MockDaemonClient({ now, startDown: true }).connection().status).toBe("down");
    const empty = await settle(new MockDaemonClient({ now, seed: "empty" }).getState());
    expect(empty.projects).toHaveLength(0);
  });
  it("rejects commands while the daemon is unreachable but still serves the last snapshot", async () => {
    const client = new MockDaemonClient({ now, startDown: true });
    // Attach the rejection handlers before advancing the simulated latency.
    const fork = expect(client.fork(SEED_IDS.featAuth)).rejects.toThrow(/ECONNREFUSED/);
    const perm = expect(client.resolvePermission("perm_1", "allow")).rejects.toThrow(/ECONNREFUSED/);
    await vi.advanceTimersByTimeAsync(100);
    await fork;
    await perm;
    expect((await settle(client.getState())).threads).toHaveLength(5);
  });
});
