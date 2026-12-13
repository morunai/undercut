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
    expect(openTabs).toEqual([SEED_IDS.featAuth, SEED_IDS.tryRedis, SEED_IDS.redisCluster]);
    expect(panes).toEqual([SEED_IDS.featAuth, null]);
  });

  it("splits into two threads and collapses the split when one tab closes", async () => {
    const { store } = await started();
    store.toggleSplit();
    expect(store.getState().ui).toMatchObject({ split: true, panes: [SEED_IDS.featAuth, SEED_IDS.tryRedis], focusedPane: 1 });
    expect(store.activeThreadId()).toBe(SEED_IDS.tryRedis);

    store.closeTab(SEED_IDS.tryRedis);
    // The freed pane picks another open tab that is not already shown.
    expect(store.getState().ui.panes).toEqual([SEED_IDS.featAuth, SEED_IDS.redisCluster]);
    store.closeTab(SEED_IDS.redisCluster);
    expect(store.getState().ui).toMatchObject({ split: false, panes: [SEED_IDS.featAuth, null] });
  });

  it("closes tabs of threads deleted on the daemon", async () => {
    const { client, store } = await started();
    const p = client.deleteThread(SEED_IDS.redisCluster);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(store.getState().ui.openTabs).not.toContain(SEED_IDS.redisCluster);
  });

  it("loads a subagent transcript on select and appends streamed messages", async () => {
    const { client, store } = await started();
    store.selectAgent(SEED_IDS.featAuth, "toolu_e2e");
    await vi.advanceTimersByTimeAsync(100);
    const loaded = store.getState().transcripts.toolu_e2e?.length ?? 0;
    expect(loaded).toBeGreaterThan(0);
    client.tick();
    expect(store.getState().transcripts.toolu_e2e?.length).toBe(loaded + 1);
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
    expect(store.getState().transcriptErrors.toolu_e2e).toMatch(/ECONNREFUSED/);
    expect(store.getState().transcripts.toolu_e2e).toBeUndefined();
    client.reconnect();
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().transcriptErrors.toolu_e2e).toBeUndefined();
    expect(store.getState().transcripts.toolu_e2e?.length).toBeGreaterThan(0);
    client.stop();
  });

  it("stays unloaded and marks the daemon down when the first snapshot fails", async () => {
    const client = new MockDaemonClient();
    vi.spyOn(client, "getState").mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1:7777"));
    const store = new AppStore(client);
    await store.start();
    expect(store.getState()).toMatchObject({ loaded: false, connection: { status: "down" } });
  });
});
