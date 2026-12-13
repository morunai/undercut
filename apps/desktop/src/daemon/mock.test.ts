import type { Event } from "@ccx/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isLaneId } from "@/lib/lanes";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import { THREAD_STATUS } from "@/styles/status";
import type { ConnectionState } from "./client";
import { MockDaemonClient } from "./mock";
import { ACME_ROOT, SEED_IDS } from "./mock-seed";
import { applyEvent } from "./reduce";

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

  it("seeds 2 repo projects + 1 workspace and threads covering every thread status, with a nested fork", async () => {
    const client = new MockDaemonClient({ now });
    const state = await settle(client.getState());
    expect(state.projects.map((p) => p.kind)).toEqual(["repo", "repo", "workspace"]);
    expect(new Set(state.threads.map((t) => t.status))).toEqual(new Set(Object.keys(THREAD_STATUS)));
    expect(state.threads.some((t) => t.awaitingTrust)).toBe(true);
    expect(state.threads.some((t) => t.unmanaged)).toBe(true);

    const undercut = buildProjectTree(state.projects, state.threads).find((g) => g.project.id === SEED_IDS.undercut);
    const flat = flattenTree(undercut?.roots ?? []).map((r) => [r.thread.id, r.depth]);
    expect(flat).toEqual([
      [SEED_IDS.featAuth, 0],
      [SEED_IDS.tryRedis, 1],
      [SEED_IDS.redisCluster, 2],
      [SEED_IDS.docsPass, 0],
    ]);
    expect(state.agents.some((a) => a.kind === "shell" && a.status === "running")).toBe(true);
    expect(state.permissions).toHaveLength(1);
    expect(state.permissions[0]?.inputDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns snapshots that callers cannot mutate", async () => {
    const client = new MockDaemonClient({ now });
    const s = await settle(client.getState());
    const n = s.threads.length;
    s.threads.length = 0;
    expect(client.peek().threads).toHaveLength(n);
  });

  it("streams protocol events with increasing seq that the shared reducer can replay", async () => {
    const client = new MockDaemonClient({ now });
    const start = await settle(client.getState());
    const events: Event[] = [];
    client.subscribe((e) => events.push(e));
    for (let i = 0; i < 8; i++) client.tick();
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.reduce(applyEvent, start)).toEqual(client.peek());
  });

  it("cycles the main thread working → needs_input → idle → working via thread.status", () => {
    const client = new MockDaemonClient({ now });
    const seen: string[] = [];
    client.subscribe((e) => {
      if (e.type === "thread.status" && e.payload.threadId === SEED_IDS.featAuth) seen.push(e.payload.status);
    });
    for (let i = 0; i < 6; i++) client.tick();
    expect(seen).toEqual(["needs_input", "idle", "working"]);
  });

  it("spawns subagents as starting, then running with an agent id, streams transcript, then ends", async () => {
    const client = new MockDaemonClient({ now });
    const events: Event[] = [];
    client.subscribe((e) => events.push(e));

    for (let i = 0; i < 3; i++) client.tick();
    const started = events.find((e) => e.type === "agent.started" && e.payload.agent.id === "toolu_sim_1");
    expect(started?.type === "agent.started" && started.payload.agent.status).toBe("starting");
    client.tick();
    const agent = client.peek().agents.find((a) => a.id === "toolu_sim_1");
    expect(agent).toMatchObject({ status: "running", agentId: "agt_sim_1" });

    for (let i = 0; i < 12; i++) client.tick();
    const appended = events.filter((e) => e.type === "transcript.appended" && e.payload.agentId === "agt_sim_1");
    expect(appended.length).toBeGreaterThan(0);
    expect(client.peek().agents.find((a) => a.id === "toolu_sim_1")?.status).toBe("done");
    expect(events.some((e) => e.type === "agent.ended" && e.payload.agent.id === "toolu_sim_1")).toBe(true);

    const page = await settle(client.getTranscript(SEED_IDS.featAuth, { agentId: "agt_sim_1" }));
    expect(page.messages.map((m) => m.kind)).toContain("tool_use");
    expect(page.agentId).toBe("agt_sim_1");
  });

  it("ticks statuslines of working threads only", () => {
    const client = new MockDaemonClient({ now });
    const before = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.featAuth);
    const idleBefore = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.docsPass);
    client.tick();
    const after = client.peek().statuslines.find((s) => s.threadId === SEED_IDS.featAuth);
    expect(after?.contextPct).toBe((before?.contextPct ?? 0) + 1);
    expect(after?.costUsd).toBeGreaterThan(before?.costUsd ?? 0);
    expect(client.peek().statuslines.find((s) => s.threadId === SEED_IDS.docsPass)).toEqual(idleBefore);
  });

  it("creates threads and nested forks", async () => {
    const client = new MockDaemonClient({ now });
    const n = client.peek().threads.length;
    const t = await settle(client.createThread({ projectId: SEED_IDS.storefront, title: "perf pass" }));
    expect(t).toMatchObject({ projectId: SEED_IDS.storefront, title: "perf pass", kind: "task", status: "idle" });

    const f = await settle(client.fork(t.id, { title: "try memo" }));
    expect(f).toMatchObject({ kind: "fork", parentThreadId: t.id, projectId: SEED_IDS.storefront });
    expect(f.worktreePath).toBe(t.worktreePath); // forks share the parent's worktree by default
    expect(f.forkPointMessageIndex).toBeGreaterThan(0);
    expect(client.peek().threads).toHaveLength(n + 2);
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
    const res = await settle(client.deleteThread(SEED_IDS.tryRedis));
    expect(res.threadId).toBe(SEED_IDS.tryRedis);
    const threads = client.peek().threads;
    expect(threads.find((t) => t.id === SEED_IDS.tryRedis)).toBeUndefined();
    expect(threads.find((t) => t.id === SEED_IDS.redisCluster)?.parentThreadId).toBe(SEED_IDS.featAuth);
    expect(client.peek().permissions.some((p) => p.threadId === SEED_IDS.tryRedis)).toBe(false);
  });

  it("prompts: submitted to a live TUI, launched for exited threads, refused for unmanaged ones", async () => {
    const client = new MockDaemonClient({ now });
    expect(await settle(client.prompt(SEED_IDS.featAuth, { text: "ship it" }))).toEqual({
      ok: true,
      delivery: "submitted",
    });
    expect(await settle(client.prompt(SEED_IDS.docsPass, { text: "again" }))).toEqual({
      ok: true,
      delivery: "launched",
    });
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.docsPass)?.status).toBe("working");
    const refused = expect(client.prompt(SEED_IDS.unmanaged, { text: "x" })).rejects.toThrow(/read-only/);
    await vi.advanceTimersByTimeAsync(100);
    await refused;
  });

  it("resumes exited threads and answers the trust dialog only when one is shown", async () => {
    const client = new MockDaemonClient({ now });
    await settle(client.openThread(SEED_IDS.docsPass));
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.docsPass)).toMatchObject({ status: "idle" });
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.docsPass)?.exitCode).toBeUndefined();

    await settle(client.trustThread(SEED_IDS.onboarding));
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.onboarding)?.awaitingTrust).toBeUndefined();
    const again = expect(client.trustThread(SEED_IDS.onboarding)).rejects.toThrow(/no trust dialog/);
    await vi.advanceTimersByTimeAsync(100);
    await again;
  });

  it("pins and marks threads done through updateThread", async () => {
    const client = new MockDaemonClient({ now });
    const t = await settle(client.updateThread(SEED_IDS.docsPass, { pinned: true, done: true }));
    expect(t).toMatchObject({ pinned: true, status: "done" });
    expect((await settle(client.updateThread(SEED_IDS.docsPass, { done: false }))).status).toBe("idle");
  });

  it("decides a permission only with matching threadId and inputDigest, once", async () => {
    const client = new MockDaemonClient({ now });
    const p = client.peek().permissions[0];
    if (!p) throw new Error("seed permission missing");
    const wrong = expect(client.decidePermission({ ...p, inputDigest: "0".repeat(64) }, "allow")).rejects.toThrow(
      /inputDigest/,
    );
    await vi.advanceTimersByTimeAsync(100);
    await wrong;

    const settled = await settle(client.decidePermission(p, "deny", "not now"));
    expect(settled).toMatchObject({ status: "denied", decidedBy: "local", message: "not now" });
    expect(client.peek().permissions).toHaveLength(0);
    expect(client.peek().threads.find((t) => t.id === SEED_IDS.tryRedis)?.status).toBe("idle");

    const twice = expect(client.decidePermission(p, "allow")).rejects.toThrow(/no longer pending/);
    await vi.advanceTimersByTimeAsync(100);
    await twice;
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
    const p = client.peek().permissions[0];
    if (!p) throw new Error("seed permission missing");
    // Attach the rejection handlers before advancing the simulated latency.
    const fork = expect(client.fork(SEED_IDS.featAuth)).rejects.toThrow(/ECONNREFUSED/);
    const perm = expect(client.decidePermission(p, "allow")).rejects.toThrow(/ECONNREFUSED/);
    await vi.advanceTimersByTimeAsync(100);
    await fork;
    await perm;
    expect((await settle(client.getState())).threads.length).toBeGreaterThan(0);
  });
});

describe("MockDaemonClient workspaces and lanes (ADR 0003)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function settle<T>(p: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(100);
    return p;
  }

  it("seeds workspace threads without worktree or branch, and lanes with daemon-shaped ids", async () => {
    const client = new MockDaemonClient();
    const state = await settle(client.getState());
    const ws = state.threads.filter((t) => t.projectId === SEED_IDS.acme);
    expect(ws.length).toBeGreaterThan(0);
    for (const t of ws) {
      expect(t.worktreePath).toBeUndefined();
      expect(t.branch).toBeUndefined();
      expect(t.cwd).toBe(ACME_ROOT);
    }
    // Repo threads keep both, and cwd = worktree.
    const repo = state.threads.find((t) => t.id === SEED_IDS.featAuth);
    expect(repo?.cwd).toBe(repo?.worktreePath);
    expect(state.lanes?.length).toBe(4);
    for (const l of state.lanes ?? []) expect(isLaneId(l.id)).toBe(true);
    expect(state.lanes?.some((l) => l.threadId === undefined)).toBe(true);
  });

  it("announces the seeded lane conflict once, on the first subscription", async () => {
    const client = new MockDaemonClient();
    const events: Event[] = [];
    client.subscribe((e) => events.push(e));
    client.subscribe((e) => events.push(e));
    await vi.advanceTimersByTimeAsync(10);
    const conflicts = events.filter((e) => e.type === "lane.conflict");
    // Two listeners, one announcement.
    expect(conflicts).toHaveLength(2);
    expect(new Set(conflicts.map((e) => e.seq)).size).toBe(1);
  });

  it("registers a repo or a workspace folder; a known path returns the existing project", async () => {
    const client = new MockDaemonClient();
    const events: Event[] = [];
    client.subscribe((e) => events.push(e));
    const repo = await settle(client.createProject({ repoPath: "/Users/me/code/notes/" }));
    expect(repo).toMatchObject({ name: "notes", repoPath: "/Users/me/code/notes", kind: "repo" });
    const ws = await settle(client.createProject({ repoPath: "/Users/me/code/my-workspace" }));
    expect(ws.kind).toBe("workspace");
    const again = await settle(client.createProject({ repoPath: "/Users/me/code/notes" }));
    expect(again.id).toBe(repo.id);
    expect(events.filter((e) => e.type === "project.created")).toHaveLength(2);
    const bad = expect(client.createProject({ repoPath: "code/notes" })).rejects.toThrow(/absolute/);
    await vi.advanceTimersByTimeAsync(100);
    await bad;
  });

  it("creates and forks workspace threads at the workspace root", async () => {
    const client = new MockDaemonClient();
    const t = await settle(client.createThread({ projectId: SEED_IDS.acme }));
    expect(t).toMatchObject({ cwd: ACME_ROOT });
    expect(t.worktreePath).toBeUndefined();
    expect(t.branch).toBeUndefined();
    const f = await settle(client.fork(t.id));
    expect(f).toMatchObject({ cwd: ACME_ROOT, parentThreadId: t.id });
    expect(f.worktreePath).toBeUndefined();
  });

  it("opens a lane shell (created once) and refuses unknown lanes", async () => {
    const client = new MockDaemonClient();
    const lane = client.peek().lanes?.[0];
    if (!lane) throw new Error("no seeded lane");
    expect(await settle(client.openLaneShell(lane.id))).toEqual({
      ok: true,
      laneId: lane.id,
      tmuxWindow: lane.id,
      created: true,
    });
    expect((await settle(client.openLaneShell(lane.id))).created).toBe(false);
    const unknown = expect(client.openLaneShell("lane_0000000000000000")).rejects.toThrow(/not found/);
    await vi.advanceTimersByTimeAsync(100);
    await unknown;
  });
});
