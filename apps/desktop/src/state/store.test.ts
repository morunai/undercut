import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "@/daemon/mock";
import { SEED_IDS } from "@/daemon/mock-seed";
import { AppStore } from "./store";

describe("AppStore", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function started() {
    const client = new MockDaemonClient();
    const store = new AppStore(client);
    const p = store.start();
    await vi.advanceTimersByTimeAsync(100);
    await p;
    return { client, store };
  }

  it("opens the first project's threads in sidebar order on first load", async () => {
    const { store } = await started();
    const { openTabs, panes } = store.getState().ui;
    expect(openTabs).toEqual([SEED_IDS.featAuth, SEED_IDS.tryRedis, SEED_IDS.redisCluster, SEED_IDS.docsPass]);
    expect(panes).toEqual([SEED_IDS.featAuth, null]);
  });

  it("splits into two threads and collapses the split when one tab closes", async () => {
    const { store } = await started();
    store.toggleSplit();
    expect(store.getState().ui).toMatchObject({
      split: true,
      panes: [SEED_IDS.featAuth, SEED_IDS.tryRedis],
      focusedPane: 1,
    });
    expect(store.activeThreadId()).toBe(SEED_IDS.tryRedis);

    store.closeTab(SEED_IDS.tryRedis);
    // The freed pane picks another open tab that is not already shown.
    expect(store.getState().ui.panes).toEqual([SEED_IDS.featAuth, SEED_IDS.redisCluster]);
    store.closeTab(SEED_IDS.redisCluster);
    expect(store.getState().ui.panes).toEqual([SEED_IDS.featAuth, SEED_IDS.docsPass]);
    store.closeTab(SEED_IDS.docsPass);
    expect(store.getState().ui).toMatchObject({ split: false, panes: [SEED_IDS.featAuth, null] });
  });

  it("closes tabs of threads deleted on the daemon", async () => {
    const { client, store } = await started();
    const p = client.deleteThread(SEED_IDS.redisCluster);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(store.getState().ui.openTabs).not.toContain(SEED_IDS.redisCluster);
  });

  it("loads a subagent transcript on select and appends transcript.appended messages", async () => {
    const { client, store } = await started();
    store.selectAgent(SEED_IDS.featAuth, "toolu_e2e");
    await vi.advanceTimersByTimeAsync(100);
    const loaded = store.getState().transcripts.agt_e2e?.length ?? 0;
    expect(loaded).toBeGreaterThan(0);
    client.tick();
    expect(store.getState().transcripts.agt_e2e?.length).toBe(loaded + 1);
  });

  it("does not fetch a transcript for an agent without an agent id yet", async () => {
    const { client, store } = await started();
    const spy = vi.spyOn(client, "getTranscript");
    store.selectAgent(SEED_IDS.featAuth, "toolu_typecheck");
    await vi.advanceTimersByTimeAsync(100);
    expect(spy).not.toHaveBeenCalled();
    expect(store.getState().ui.selectedAgent[SEED_IDS.featAuth]).toBe("toolu_typecheck");
  });

  it("resumes exited threads, trusts folders and pins through the client", async () => {
    const { store } = await started();
    const done = Promise.all([
      store.resumeThread(SEED_IDS.docsPass),
      store.trustThread(SEED_IDS.onboarding),
      store.setPinned(SEED_IDS.fixCart, true),
    ]);
    await vi.advanceTimersByTimeAsync(100);
    await done;
    const byId = (id: string) => store.getState().daemon.threads.find((t) => t.id === id);
    expect(byId(SEED_IDS.docsPass)?.status).toBe("idle");
    expect(byId(SEED_IDS.onboarding)?.awaitingTrust).toBeUndefined();
    expect(byId(SEED_IDS.fixCart)?.pinned).toBe(true);
    expect(store.getState().commandError).toBeNull();
  });

  it("tracks connection state from the client", async () => {
    const { client, store } = await started();
    client.simulateOutage();
    expect(store.getState().connection.status).toBe("reconnecting");
    store.reconnect();
    expect(store.getState().connection.status).toBe("open");
  });
  it("reports failed commands instead of rejecting, and clears the error on dismiss", async () => {
    const { client, store } = await started();
    client.simulateOutage();
    const p = store.forkActive();
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBeUndefined();
    expect(store.getState().commandError?.message).toMatch(/Couldn't fork the thread: ECONNREFUSED/);
    store.dismissCommandError();
    expect(store.getState().commandError).toBeNull();
    client.stop();
  });

  it("surfaces a transcript load failure and retries it after reconnecting", async () => {
    const { client, store } = await started();
    client.simulateOutage();
    store.selectAgent(SEED_IDS.featAuth, "toolu_e2e");
    await vi.advanceTimersByTimeAsync(100);
    expect(store.getState().transcriptErrors.agt_e2e).toMatch(/ECONNREFUSED/);
    expect(store.getState().transcripts.agt_e2e).toBeUndefined();
    client.reconnect();
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().transcriptErrors.agt_e2e).toBeUndefined();
    expect(store.getState().transcripts.agt_e2e?.length).toBeGreaterThan(0);
    client.stop();
  });

  it("stays unloaded and marks the daemon down when the first snapshot fails", async () => {
    const client = new MockDaemonClient();
    vi.spyOn(client, "getState").mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1:47800"));
    const store = new AppStore(client);
    await store.start();
    expect(store.getState()).toMatchObject({ loaded: false, connection: { status: "down" } });
  });

  it("opens lane shells as tabs, records conflicts, and closes the tab when the lane goes away", async () => {
    const { client, store } = await started();
    const lane = store.getState().daemon.lanes?.find((l) => l.threadId === SEED_IDS.billing);
    if (!lane) throw new Error("no billing lane");
    // The seeded warning arrived with the first subscription.
    expect(store.getState().laneConflicts[lane.id]).toEqual([SEED_IDS.billing, SEED_IDS.loginFlow]);

    const p = store.openLaneShell(lane.id);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(store.getState().ui.openTabs).toContain(lane.id);
    expect(store.activeThreadId()).toBe(lane.id);
    expect(store.activeThread()).toBeUndefined();

    // New thread from a lane tab goes to the lane's project.
    const created = store.createThread();
    await vi.advanceTimersByTimeAsync(100);
    await created;
    const newest = store.getState().daemon.threads.at(-1);
    expect(newest?.projectId).toBe(SEED_IDS.acme);
    expect(newest?.worktreePath).toBeUndefined();

    client.removeLane(lane.id);
    expect(store.getState().ui.openTabs).not.toContain(lane.id);
    expect(store.getState().laneConflicts[lane.id]).toBeUndefined();
    expect(store.getState().daemon.lanes?.some((l) => l.id === lane.id)).toBe(false);
  });

  it("forks the focused thread into a new tab nested under its parent", async () => {
    const { store } = await started();
    const p = store.forkActive();
    await vi.advanceTimersByTimeAsync(100);
    await p;
    const fork = store.getState().daemon.threads.at(-1);
    expect(fork?.parentThreadId).toBe(SEED_IDS.featAuth);
    expect(store.activeThreadId()).toBe(fork?.id);
    expect(store.getState().ui.openTabs.at(-1)).toBe(fork?.id);
  });

  it("adds a project from the path dialog, with inline errors", async () => {
    const { store } = await started();
    await store.requestAddProject();
    expect(store.getState().ui.addProjectOpen).toBe(true);
    expect(await store.addProject("  ")).toMatch(/absolute path/);
    expect(await store.addProject("code/x")).toMatch(/absolute path/);
    const p = store.addProject("/Users/me/code/acme-2/workspace");
    await vi.advanceTimersByTimeAsync(100);
    expect(await p).toBeNull();
    expect(store.getState().ui.addProjectOpen).toBe(false);
    expect(store.getState().daemon.projects.at(-1)).toMatchObject({ name: "workspace", kind: "workspace" });
  });

  it("adds a project with the native folder picker when there is one, and ignores a cancel", async () => {
    const client = new MockDaemonClient();
    const picks: Array<string | null> = [null, "/Users/me/code/picked"];
    const store = new AppStore(client, { pickFolder: async () => picks.shift() ?? null });
    const started = store.start();
    await vi.advanceTimersByTimeAsync(100);
    await started;
    const n = store.getState().daemon.projects.length;
    await store.requestAddProject();
    expect(store.getState().daemon.projects).toHaveLength(n);
    const p = store.requestAddProject();
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(store.getState().ui.addProjectOpen).toBe(false);
    expect(store.getState().daemon.projects.at(-1)?.repoPath).toBe("/Users/me/code/picked");
    expect(store.getState().commandError).toBeNull();
  });
});
