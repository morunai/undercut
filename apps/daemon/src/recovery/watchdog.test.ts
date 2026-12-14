/** Recovery while the daemon runs (QA P1 #11): a lost tmux server is rebuilt within ~2 s and reported. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecoveryInfo, Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { type Daemon, startDaemon } from "../daemon";
import type { BusEvent, RecoveryReport } from "../interfaces";
import { createStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import { tempDir, testTmuxSocket } from "../testing";
import { summarizeRecovery, TmuxWatchdog } from "./watchdog";

setDefaultTimeout(30_000);

const report = (over: Partial<RecoveryReport> = {}): RecoveryReport => ({
  windowsRecreated: [],
  resumed: [],
  agentsInterrupted: 0,
  orphanWindows: [],
  ...over,
});

describe("summarizeRecovery", () => {
  test("names what stopped (claude / shell) and which conversations resume", () => {
    const before: Thread[] = [
      makeThread({ id: "thr_w", status: "working", activeSessionId: "s-w", resumable: true }),
      makeThread({ id: "thr_t", kind: "terminal", status: "idle", claudeRunning: true }),
      makeThread({ id: "thr_s", kind: "terminal", status: "idle" }),
      makeThread({ id: "thr_x", status: "exited", activeSessionId: "s-x", resumable: true }),
      makeThread({ id: "thr_n", status: "idle" }), // its window survived
    ];
    const info = summarizeRecovery(
      "tmux_lost",
      5,
      before,
      report({ windowsRecreated: ["thr_w", "thr_t", "thr_s", "thr_x"], resumed: ["thr_w"], agentsInterrupted: 2 }),
      (id) => before.find((t) => t.id === id),
    );
    expect(info).toEqual({
      reason: "tmux_lost",
      at: 5,
      stopped: [
        { threadId: "thr_w", title: "title thr_w", processes: ["claude"], wasWorking: true },
        { threadId: "thr_t", title: "title thr_t", processes: ["shell", "claude"] },
        { threadId: "thr_s", title: "title thr_s", processes: ["shell"] },
      ],
      resumable: [
        { threadId: "thr_w", title: "title thr_w", sessionId: "s-w", resumed: true },
        { threadId: "thr_x", title: "title thr_x", sessionId: "s-x", resumed: false },
      ],
      windowsRecreated: 4,
      agentsInterrupted: 2,
    });
  });
});

describe("TmuxWatchdog", () => {
  test("a missing or replaced server is a loss: recover once, eager for working threads, report it", async () => {
    const store = createStore({ path: ":memory:", clock: new ManualClock() });
    store.insertProject(makeProject());
    store.insertThread(makeThread({ id: "thr_w", status: "working" }));
    store.insertThread(makeThread({ id: "thr_i", status: "idle", pinned: true }));
    let pid: number | undefined = 100;
    const eagerSeen: string[] = [];
    const infos: RecoveryInfo[] = [];
    const dog = new TmuxWatchdog({
      tmux: { serverPid: async () => pid },
      store,
      clock: new ManualClock(),
      intervalMs: 0,
      recover: async (eager) => {
        for (const t of store.listThreads()) if (eager(t)) eagerSeen.push(t.id);
        // Hooks of the dying claude already marked it exited: the summary still knows it was working.
        pid = 200;
        return report({ windowsRecreated: ["thr_w", "thr_i"], resumed: ["thr_i", "thr_w"] });
      },
      onRecovered: (i) => infos.push(i),
    });
    await dog.start();
    await dog.check();
    expect(infos).toEqual([]);
    store.updateThread("thr_w", { status: "exited" });
    pid = undefined;
    await dog.check();
    expect(eagerSeen).toEqual(["thr_w"]);
    expect(infos).toHaveLength(1);
    expect(infos[0]?.stopped.map((s) => [s.threadId, s.wasWorking === true])).toEqual([
      ["thr_i", false],
      ["thr_w", true],
    ]);
    // Watching the new server now: no second recovery.
    await dog.check();
    expect(infos).toHaveLength(1);
    // Replaced by another server without the watchdog seeing it down: also a loss.
    pid = 300;
    await dog.check();
    expect(infos).toHaveLength(2);
    await dog.stop();
    store.close();
  });
});

describe("the daemon", () => {
  const socket = testTmuxSocket();
  let daemon: Daemon | undefined;
  afterAll(async () => {
    await daemon?.stop();
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  });

  test("tmux killed while it runs: windows come back within ~2 s, the pinned thread resumes, a recovery event says so", async () => {
    const home = join(tempDir("watch-"), "ccx");
    const env = { ...process.env, CCX_HOME: home, CCX_PORT: "", CCX_TMUX_SOCKET: socket };
    daemon = await startDaemon({
      env,
      port: 0,
      bind: { tailscale: false },
      log: () => {},
      paneMonitorMs: 0,
      elsewhereMs: 0,
      activityMs: 0,
      trustProbe: false,
      tmuxWatchMs: 200,
    });
    const d = daemon;
    const repo = join(realpathSync(tempDir("watch-repo-")), "app");
    mkdirSync(repo);
    spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "f"), "x");
    spawnSync("git", ["-C", repo, "add", "."]);
    spawnSync("git", ["-C", repo, "commit", "-qm", "i"]);
    const { thread: pinned } = await d.threads.createThread({ repoPath: repo, title: "pinned" });
    d.threads.updateThread(pinned.id, { pinned: true });
    const { thread: other } = await d.threads.createThread({ repoPath: repo, title: "other" });
    const events: BusEvent[] = [];
    // A tick while the server is alive records what runs.
    await Bun.sleep(400);
    const off = bus(d).subscribe((e) => events.push(e));

    const killedAt = Date.now();
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    const deadline = Date.now() + 5000;
    while (!events.some((e) => e.type === "recovery") && Date.now() < deadline) await Bun.sleep(50);
    off();
    const ev = events.find((e) => e.type === "recovery") as Extract<BusEvent, { type: "recovery" }> | undefined;
    expect(ev).toBeDefined();
    expect(Date.now() - killedAt).toBeLessThan(4000);
    const info = ev?.payload.recovery as RecoveryInfo;
    expect(info.reason).toBe("tmux_lost");
    expect(info.stopped.map((s) => s.threadId).sort()).toEqual([pinned.id, other.id].sort());
    expect(info.windowsRecreated).toBe(2);
    const windows = spawnSync("tmux", ["-L", socket, "list-windows", "-a", "-F", "#{window_name}"], {
      encoding: "utf8",
    }).stdout;
    expect(windows).toContain(pinned.id);
    expect(windows).toContain(other.id);
    expect(d.store.getThread(other.id)?.status).toBe("dormant");
    expect(d.store.getThread(pinned.id)?.status).not.toBe("dormant");
    expect(d.threads.snapshot().recovery?.reason).toBe("tmux_lost");
  });
});

/** The daemon's bus (through the server's event stream is overkill for a test). */
function bus(d: Daemon) {
  return (d.threads as unknown as { deps: { bus: { subscribe(fn: (e: BusEvent) => void): () => void } } }).deps.bus;
}
