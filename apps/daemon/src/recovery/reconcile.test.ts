/**
 * D29 lazy recovery against a real SQLite store (:memory:) and a real tmux server on a private socket
 * (`ccx-test-<pid>-rec`), with a fake TUI instead of claude. Never the default or `-L ccx` server.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadStatus } from "@ccx/protocol";
import { systemClock } from "../clock";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createStore, type SqliteStore } from "../store";
import { makeAgent, makeProject, makeSession, makeThread } from "../store/fixtures";
import { tempDir } from "../testing";
import type { LaunchContext } from "../threads/launch";
import { terminalPaths } from "../threads/terminal";
import { unreadAfter } from "../threads/unread";
import { type CliTmuxServer, createTmuxServer } from "../tmux/server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil, writeFakeTui } from "../tmux/testkit";
import { createRecovery, type RecoveryDeps } from "./reconcile";

setDefaultTimeout(30_000);

const socket = privateSocket("rec");
const tmux: CliTmuxServer = createTmuxServer({ socket, sessionName: "ccx" });
let fake: { bin: string; dir: string };
let ctx: LaunchContext;

let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let dormantMarks: string[];

function launches(threadId: string): string[] {
  const file = join(fake.dir, `${threadId}.json`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { argv: string }).argv);
}

function threadsDep(): RecoveryDeps["threads"] {
  return {
    setStatus(id: string, status: ThreadStatus) {
      const before = store.getThread(id);
      const unread = before ? unreadAfter(before, status, Date.now()) : undefined;
      const thread = store.updateThread(id, { status, ...(unread !== undefined ? { unread } : {}) });
      if (before && before.status !== status) {
        bus.publish("thread.status", { threadId: id, status, previousStatus: before.status }, id);
      }
      return thread;
    },
    async openThread() {},
    markDormant(id: string) {
      dormantMarks.push(id);
    },
  };
}

function deps(over: Partial<RecoveryDeps> = {}): RecoveryDeps {
  return {
    store,
    tmux,
    threads: threadsDep(),
    bus,
    clock: systemClock,
    launch: ctx,
    staggerMs: 50,
    ...over,
  };
}

function seed() {
  const wt = (name: string) => tempDir(`rec-${name}-`);
  store.insertProject(makeProject({ id: "prj_a", repoPath: wt("repo") }));
  const ids = {
    idle: "thr_idle",
    pinned: "thr_pinned",
    pendingFork: "thr_pfork",
    done: "thr_done",
    unmanaged: "thr_unmanaged",
  };
  store.insertThread(makeThread({ id: ids.idle, worktreePath: wt("idle"), status: "working", activeSessionId: "s1" }));
  store.insertThread(
    makeThread({ id: ids.pinned, worktreePath: wt("pinned"), pinned: true, activeSessionId: "s2", status: "idle" }),
  );
  store.insertThread(
    makeThread({
      id: ids.pendingFork,
      kind: "fork",
      parentThreadId: ids.idle,
      pendingSessionId: "x3",
      worktreePath: wt("fork"),
    }),
  );
  store.insertThread(makeThread({ id: ids.done, worktreePath: wt("done"), status: "done", activeSessionId: "s4" }));
  store.insertThread(makeThread({ id: ids.unmanaged, worktreePath: wt("unm"), unmanaged: true }));
  store.upsertAgent(makeAgent({ id: "toolu_1", threadId: ids.idle, sessionId: "s1", status: "running" }));
  store.upsertAgent(makeAgent({ id: "toolu_2", threadId: ids.idle, sessionId: "s1", status: "starting" }));
  return ids;
}

beforeEach(() => {
  killTestServer(socket);
  fake = writeFakeTui();
  ctx = { claudeBin: fake.bin, daemonUrl: "http://127.0.0.1:1", home: tempDir("rec-home-") };
  store = createStore({ path: ":memory:", clock: systemClock });
  bus = new InMemoryEventBus({ clock: systemClock });
  events = [];
  dormantMarks = [];
  bus.subscribe((e) => events.push(e));
});

afterAll(() => killTestServer(socket));

describe("lazy recovery (D29)", () => {
  test("tmux gone: placeholders for every managed thread, only the pinned one starts, agents interrupted", async () => {
    const ids = seed();
    const t0 = performance.now();
    let expired = 0;
    const report = await createRecovery(
      deps({
        expirePermissions: () => {
          expired++;
          return 2;
        },
      }),
    ).reconcile();

    expect(report.windowsRecreated.sort()).toEqual([ids.idle, ids.pinned, ids.pendingFork, ids.done].sort());
    expect(report.resumed).toEqual([ids.pinned]);
    expect(report.pendingForks).toEqual([ids.pendingFork]);
    expect(report.agentsInterrupted).toBe(2);
    expect(report.permissionsExpired).toBe(2);
    expect(expired).toBe(1);
    expect(report.orphanWindows).toEqual([]);
    expect(store.getAgent("toolu_1")?.status).toBe("interrupted");
    expect(store.getAgent("toolu_2")?.status).toBe("interrupted");
    expect(events.filter((e) => e.type === "agent.ended")).toHaveLength(2);

    // Statuses: dormant (done kept: user-set), pinned back to idle after its release.
    expect(store.getThread(ids.idle)?.status).toBe("dormant");
    expect(store.getThread(ids.pendingFork)?.status).toBe("dormant");
    expect(store.getThread(ids.done)?.status).toBe("done");
    expect(store.getThread(ids.pinned)?.status).toBe("idle");
    expect(dormantMarks).toContain(ids.idle);

    // Window and pane ids stored (D27).
    const idle = store.getThread(ids.idle);
    expect(idle?.tmuxPaneId).toMatch(/^%\d+$/);
    expect(idle?.tmuxWindowId).toMatch(/^@\d+$/);
    expect(await tmux.paneRef(ids.idle)).toEqual({
      windowId: idle?.tmuxWindowId as string,
      paneId: idle?.tmuxPaneId as string,
    });

    // Unmanaged sessions have no ccx window.
    expect(await tmux.hasWindow(ids.unmanaged)).toBe(false);

    // Exactly one claude: the pinned thread's, resuming its session.
    await waitUntil(() => launches(ids.pinned).length === 1);
    await Bun.sleep(300);
    expect(launches(ids.pinned)).toEqual(["--resume s2"]);
    for (const id of [ids.idle, ids.pendingFork, ids.done]) expect(launches(id)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(10_000);

    // Opening later releases exactly once; the pending fork re-runs with the same session id (D4.5).
    await tmux.release(ids.idle);
    await tmux.release(ids.idle);
    await tmux.release(ids.pendingFork);
    await waitUntil(() => launches(ids.idle).length === 1 && launches(ids.pendingFork).length === 1);
    expect(launches(ids.idle)).toEqual(["--resume s1"]);
    expect(launches(ids.pendingFork)).toEqual(["--resume s1 --fork-session --session-id x3"]);
  });

  test("daemon-only restart: live windows are kept, lazy ones stay dormant, dead panes become exited", async () => {
    const ids = seed();
    await createRecovery(deps()).reconcile();
    await waitUntil(() => launches(ids.pinned).length === 1);
    // claude of the idle thread exits with 3 after being opened.
    await tmux.release(ids.idle);
    await waitUntil(() => launches(ids.idle).length === 1);
    const pane = store.getThread(ids.idle)?.tmuxPaneId as string;
    await tmux.respawnPane(
      pane,
      { cwd: store.getThread(ids.idle)?.worktreePath as string, env: {}, cmd: ["/bin/sh", "-c", "exit 3"] },
      { kill: true },
    );
    await waitUntil(async () => (await tmux.listWindows()).find((w) => w.name === ids.idle)?.paneDead);
    store.upsertAgent(makeAgent({ id: "toolu_live", threadId: ids.pinned, sessionId: "s2", status: "running" }));
    // A shell the user opened inside session `ccx`: not ours, never reported, matched or killed (ADR 0003 §2.4).
    tmuxRaw(socket, "new-window", "-d", "-t", "=ccx:", "-n", "stray", "sleep", "60");
    // A ccx thread window whose row is gone (pre-marker naming): reported, never killed.
    tmuxRaw(socket, "new-window", "-d", "-t", "=ccx:", "-n", "thr_gone", "sleep", "60");

    events.length = 0;
    dormantMarks = [];
    const interrupted: string[][] = [];
    const again = await createRecovery(
      deps({
        interruptAgents: (threadIds) => {
          interrupted.push([...threadIds]);
          return 0;
        },
      }),
    ).reconcile();
    expect(again.windowsRecreated).toEqual([]);
    expect(again.resumed).toEqual([]);
    expect(again.orphanWindows).toEqual(["thr_gone"]);
    expect(await tmux.hasWindow("stray")).toBe(true); // never killed
    expect(await tmux.hasWindow("thr_gone")).toBe(true);
    expect(store.getThread(ids.idle)?.status).toBe("exited");
    expect(store.getThread(ids.idle)?.exitCode).toBe(3);
    // It crashed while no daemon ran: told as such.
    expect(store.getThread(ids.idle)?.lastExit).toMatchObject({ what: "claude", code: 3 });
    expect(store.getThread(ids.idle)?.unread).toBeDefined();
    expect(store.getThread(ids.pendingFork)?.status).toBe("dormant");
    expect(dormantMarks).toContain(ids.pendingFork);
    // The pinned thread's claude is alive: its agent is left alone; the others are handed to the agents module.
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]?.sort()).toEqual([ids.idle, ids.pendingFork, ids.done].sort());
    expect(store.getAgent("toolu_live")?.status).toBe("running");
    await Bun.sleep(200);
    expect(launches(ids.pinned)).toHaveLength(1); // no double launch
    expect(launches(ids.pendingFork)).toEqual([]);
  });

  test("D4.5: a confirmed fork whose file never appeared re-forks with the same id; D11 cross-check", async () => {
    store.insertProject(makeProject({ id: "prj_a" }));
    store.insertThread(makeThread({ id: "thr_parent", worktreePath: tempDir("p-"), activeSessionId: "sp" }));
    store.insertThread(
      makeThread({
        id: "thr_child",
        kind: "fork",
        parentThreadId: "thr_parent",
        activeSessionId: "x7",
        worktreePath: tempDir("c-"),
      }),
    );
    const seen: string[] = [];
    const report = await createRecovery(
      deps({
        sessionExists: async (sid) => {
          seen.push(sid);
          return sid !== "x7";
        },
      }),
    ).reconcile();
    expect(report.pendingForks).toEqual(["thr_child"]);
    expect(seen).toContain("x7");
    await tmux.release("thr_child");
    await tmux.release("thr_parent");
    await waitUntil(() => launches("thr_child").length === 1 && launches("thr_parent").length === 1);
    expect(launches("thr_child")).toEqual(["--resume sp --fork-session --session-id x7"]);
    expect(launches("thr_parent")).toEqual(["--resume sp"]);

    // D11: a live pane whose pid is not a claude process counts as "claude not running".
    const interrupted: string[] = [];
    await createRecovery(
      deps({
        liveClaude: async () => [],
        interruptAgents: (threadIds) => {
          interrupted.push(...threadIds);
          return 0;
        },
      }),
    ).reconcile();
    expect(interrupted.sort()).toEqual(["thr_child", "thr_parent"]);
  });

  test("a claude that never got a message starts new, in a terminal tab as a shell; one that did resumes", async () => {
    store.insertProject(makeProject({ id: "prj_a" }));
    const add = (id: string, over: Parameters<typeof makeThread>[0]) =>
      store.insertThread(makeThread({ id, worktreePath: tempDir("n-"), ...over }));
    add("thr_empty", { activeSessionId: "empty" });
    add("thr_used", { activeSessionId: "used" });
    const tab = { kind: "terminal", claudeRunning: true, status: "working" } as const;
    add("thr_tab", { ...tab, activeSessionId: "empty-tab" });
    add("thr_tab_used", { ...tab, activeSessionId: "used-tab" });
    // Had messages, but Claude Code removed its transcript since.
    add("thr_gone", { activeSessionId: "gone" });
    store.upsertSession(makeSession({ id: "gone", threadId: "thr_gone" }));
    store.markSessionHasMessages("gone");
    ctx = { ...ctx, shell: "/bin/sh", terminal: terminalPaths(tempDir("n-home-")) };
    await createRecovery(deps({ sessionExists: async (sid) => sid.startsWith("used") })).reconcile();
    await tmux.release("thr_empty");
    await tmux.release("thr_used");
    await waitUntil(() => launches("thr_empty").length === 1 && launches("thr_used").length === 1);
    expect(launches("thr_empty")).toEqual([""]);
    expect(launches("thr_used")).toEqual(["--resume used"]);
    expect(store.getThread("thr_gone")).toMatchObject({ resumable: false });
    expect(store.getThread("thr_gone")?.statusNote).toContain("history");
    expect(store.getThread("thr_empty")?.statusNote).toBeUndefined();
    expect(store.getThread("thr_tab")).toMatchObject({ status: "dormant" });
    expect(store.getThread("thr_tab")?.claudeRunning).toBeFalsy();
    expect(store.getThread("thr_tab_used")?.claudeRunning).toBe(true);
  });

  test("legacy path without a launch context still recreates dormant windows through ThreadService", async () => {
    store.insertProject(makeProject({ id: "prj_a" }));
    store.insertThread(makeThread({ id: "thr_legacy", worktreePath: tempDir("l-") }));
    const recreated: string[] = [];
    const threads = {
      ...threadsDep(),
      async recreateDormant(t: { id: string }) {
        recreated.push(t.id);
      },
    };
    const report = await createRecovery(deps({ launch: undefined, threads })).reconcile();
    expect(recreated).toEqual(["thr_legacy"]);
    expect(report.windowsRecreated).toEqual(["thr_legacy"]);
  });

  test("a daemon that ended in the middle of a handoff: the parked window opens the first agent, once somebody wants to", async () => {
    store.insertProject(makeProject({ id: "prj_a", repoPath: tempDir("rec-h-") }));
    const handoff = { from: "claude", to: "codex", at: 1, state: "starting", sessionId: "s1" };
    // The row had gone to Codex, the window not yet.
    store.insertThread(makeThread({ id: "thr_h", worktreePath: tempDir("rec-h1-"), agent: "codex" }));
    store.updateThread("thr_h", { handoff });
    store.upsertSession(makeSession({ id: "s1", threadId: "thr_h", endedAt: 2, endReason: "handoff" }));
    await tmux.ensureSession();
    const cwd = store.getThread("thr_h")?.cwd as string;
    const old = { cwd, env: { CCX_THREAD_ID: "thr_h" }, cmd: [fake.bin, "old"] };
    await tmux.newWindow("thr_h", old.cwd, old.env, old.cmd);
    await waitUntil(() => launches("thr_h").length === 1);
    const pane = (await tmux.paneRef("thr_h"))?.paneId as string;
    await tmux.parkPane("thr_h", pane, { ...old, cmd: [fake.bin, "--resume s1"] }, "Handing over to Codex…");
    await waitUntil(async () => (await tmux.capture("thr_h")).includes("Handing over to Codex…"));
    // Whoever looks at it now starts nothing.
    expect(await tmux.tryRelease("thr_h")).toBe(false);
    const prompt = join(ctx.home, "prompts", "thr_h-1");
    mkdirSync(join(ctx.home, "prompts"));
    writeFileSync(prompt, "[Undercut handoff from Claude Code]");

    await createRecovery(deps({ inHandoff: () => true })).reconcile();
    expect(store.getThread("thr_h")).toMatchObject({ agent: "codex", handoff }); // it is still being done
    await createRecovery(deps()).reconcile();
    const back = store.getThread("thr_h");
    expect(back?.agent).toBeUndefined();
    expect(back).toMatchObject({ status: "dormant", activeSessionId: "s1", handoff: { state: "failed" } });
    expect(store.getSession("s1")?.endedAt).toBeUndefined();
    expect(existsSync(prompt)).toBe(false);
    expect(await tmux.tryRelease("thr_h")).toBe(true);
    await waitUntil(() => launches("thr_h").length === 2);
    expect(launches("thr_h")).toEqual(["old", "--resume s1"]);
  });
});
