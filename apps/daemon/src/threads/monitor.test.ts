/** PaneMonitor (D28/D29 status from tmux) against a scripted fake tmux and a real :memory: store. */
import { beforeEach, expect, test } from "bun:test";
import type { ThreadStatus } from "@ccx/protocol";
import { systemClock } from "../clock";
import { type BusEvent, InMemoryEventBus } from "../events";
import type { TmuxWindowInfo } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import type { PaneSnapshot } from "./foreground";
import { PaneMonitor } from "./monitor";

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let windows: (TmuxWindowInfo & { lazy?: boolean })[];
let monitor: PaneMonitor;
let pane: PaneSnapshot | undefined;

const win = (name: string, over: Partial<TmuxWindowInfo & { lazy: boolean }> = {}) => ({
  name,
  index: 1,
  paneDead: false,
  windowId: "@1",
  paneId: "%1",
  lazy: false,
  ...over,
});

beforeEach(() => {
  store = createStore({ path: ":memory:", clock: systemClock });
  bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  windows = [];
  store.insertProject(makeProject());
  monitor = new PaneMonitor({
    store,
    bus,
    tmux: { listWindows: async () => windows, serverRunning: async () => true },
    threads: {
      setStatus(id: string, status: ThreadStatus) {
        const before = store.getThread(id);
        const t = store.updateThread(id, { status });
        bus.publish("thread.status", { threadId: id, status, previousStatus: before?.status ?? status }, id);
        return t;
      },
    },
    intervalMs: 0,
    paneInspector: async () => pane,
  });
});

const status = (id: string) => store.getThread(id)?.status;

test("dead pane → exited with its exit code; a restart (dead → running) → idle", async () => {
  store.insertThread(makeThread({ id: "thr_a", status: "working" }));
  windows = [win("thr_a")];
  await monitor.check();
  expect(status("thr_a")).toBe("working");
  expect(store.getThread("thr_a")).toMatchObject({ tmuxWindowId: "@1", tmuxPaneId: "%1" });

  windows = [win("thr_a", { paneDead: true, paneDeadStatus: 3 })];
  await monitor.check();
  expect(store.getThread("thr_a")).toMatchObject({ status: "exited", exitCode: 3 });

  windows = [win("thr_a")];
  await monitor.check();
  expect(status("thr_a")).toBe("idle");
});

test("SessionEnd's `exited` does not flap back to idle while the pane is still dying", async () => {
  store.insertThread(makeThread({ id: "thr_a", status: "idle" }));
  windows = [win("thr_a")];
  await monitor.check();
  store.updateThread("thr_a", { status: "exited" });
  await monitor.check(); // still running for a moment
  expect(status("thr_a")).toBe("exited");
});

test("lazy placeholder → dormant; done and unmanaged threads are left alone; ids refresh", async () => {
  store.insertThread(makeThread({ id: "thr_lazy", status: "idle" }));
  store.insertThread(makeThread({ id: "thr_done", status: "done" }));
  store.insertThread(makeThread({ id: "thr_unm", status: "idle", unmanaged: true, tmuxWindow: "" }));
  windows = [win("thr_lazy", { lazy: true, paneId: "%7" }), win("thr_done", { paneDead: true, paneId: "%8" })];
  await monitor.check();
  expect(status("thr_lazy")).toBe("dormant");
  expect(store.getThread("thr_lazy")?.tmuxPaneId).toBe("%7");
  expect(status("thr_done")).toBe("done");
  expect(status("thr_unm")).toBe("idle");
});

test("a missing window counts only after it was seen (rows are written before their window)", async () => {
  store.insertThread(makeThread({ id: "thr_new", status: "idle" }));
  await monitor.check();
  expect(status("thr_new")).toBe("idle");
  windows = [win("thr_new")];
  await monitor.check();
  windows = [];
  await monitor.check();
  expect(status("thr_new")).toBe("exited");
  expect(events.filter((e) => e.type === "thread.status")).toHaveLength(1);
});

test("windows ccx did not create (user shells) and lane shells are never taken for a thread's window", async () => {
  store.insertThread(makeThread({ id: "thr_a", status: "idle" }));
  windows = [win("thr_a", { windowId: "@1", paneId: "%1" })];
  await monitor.check();
  // The thread's window is killed by hand; a user window (and a lane shell) now carry the same name.
  windows = [
    win("thr_a", { managed: false, paneDead: true, paneDeadStatus: 9, windowId: "@9", paneId: "%9" }),
    win("thr_a", { managed: true, ccxKind: "lane", windowId: "@8", paneId: "%8" }),
  ];
  await monitor.check();
  expect(store.getThread("thr_a")).toMatchObject({ status: "exited", tmuxWindowId: "@1", tmuxPaneId: "%1" });
  expect(store.getThread("thr_a")?.exitCode).toBeUndefined();
});

test("lastExit: a terminal tab's dead pane is its shell; a claude tab's is claude (keeping the SessionEnd reason)", async () => {
  store.insertThread(makeThread({ id: "thr_t", kind: "terminal", status: "idle" }));
  store.insertThread(makeThread({ id: "thr_c", tmuxWindow: "thr_c", status: "idle" }));
  windows = [win("thr_t"), win("thr_c", { windowId: "@2", paneId: "%2" })];
  await monitor.check();
  expect(store.getThread("thr_t")?.lastExit).toBeUndefined();
  store.updateThread("thr_c", { lastExit: { what: "claude", at: Date.now(), reason: "prompt_input_exit" } });
  windows = [
    win("thr_t", { paneDead: true, paneDeadStatus: 0 }),
    win("thr_c", { windowId: "@2", paneId: "%2", paneDead: true, paneDeadStatus: 1 }),
  ];
  await monitor.check();
  expect(store.getThread("thr_t")?.lastExit).toMatchObject({ what: "shell", code: 0 });
  expect(store.getThread("thr_c")?.lastExit).toMatchObject({ what: "claude", code: 1, reason: "prompt_input_exit" });
  // Recorded once per death.
  const n = events.filter((e) => e.type === "thread.updated").length;
  await monitor.check();
  expect(events.filter((e) => e.type === "thread.updated").length).toBe(n);
});

test("claude killed in a terminal tab (no SessionEnd): idle and not running; suspended, unknown or yet to come: stays", async () => {
  store.insertThread(makeThread({ id: "thr_t", kind: "terminal", status: "idle", claudeRunning: true }));
  const shell = { pid: 7, pgid: 7, comm: "zsh", args: "-zsh" };
  const claude = { pid: 8, pgid: 8, comm: "claude", args: "claude" };
  const leader = { pid: 7, pgid: 7, tpgid: 7, comm: "zsh" };
  const running = () => store.getThread("thr_t")?.claudeRunning === true;
  windows = [win("thr_t", { panePid: 7 })];
  const look = (processes?: PaneSnapshot["processes"]) => {
    pane = processes && { leader, processes };
    return monitor.check();
  };
  await look([shell]); // recovered: the shell resumes it in a moment
  await look([shell, claude]);
  await look();
  expect(running()).toBe(true);
  await look([shell]);
  expect(running()).toBe(false);

  store.updateThread("thr_t", { status: "working", claudeRunning: true });
  await look([shell]);
  expect([status("thr_t"), running()]).toEqual(["idle", false]);
});
