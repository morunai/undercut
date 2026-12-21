/**
 * Open-elsewhere detection (pure, over fake process tables) and take over. The only processes ever signalled are
 * `sleep`s this test spawns itself; every other pid is fake.
 */
import { describe, expect, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import type { TmuxWindowInfo } from "../interfaces";
import { createStore } from "../store";
import {
  appOf,
  detectElsewhere,
  ElsewhereTracker,
  isClaudeCli,
  type ProcessInfo,
  parsePs,
  sessionIdsInArgs,
  systemKiller,
  systemProcessLister,
  writtenSessionsInArgs,
} from "./elsewhere";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

/** launchd(1) → Warp → zsh → claude, and the ccx tmux server → pane shell → claude. */
function table(extra: ProcessInfo[] = []): ProcessInfo[] {
  return [
    { pid: 1, ppid: 0, comm: "launchd", args: "/sbin/launchd" },
    { pid: 10, ppid: 1, comm: "stable", args: "/Applications/Warp.app/Contents/MacOS/stable" },
    { pid: 11, ppid: 10, tty: "ttys003", comm: "zsh", args: "-zsh" },
    { pid: 20, ppid: 1, comm: "iTerm2", args: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
    { pid: 21, ppid: 20, tty: "ttys004", comm: "login", args: "login -fp alex" },
    { pid: 22, ppid: 21, tty: "ttys004", comm: "zsh", args: "-zsh" },
    { pid: 50, ppid: 1, comm: "tmux", args: "tmux -L ccx new-session -d -s ccx" },
    { pid: 100, ppid: 50, tty: "ttys010", comm: "2.1.346", args: `claude --settings /h/s.json --resume ${S1}` },
    ...extra,
  ];
}

const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({
  id,
  projectId: "prj_1",
  title: id,
  kind: "task",
  cwd: "/repo",
  tmuxWindow: id,
  status: "idle",
  sessionIds: [],
  pinned: false,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

describe("process table helpers", () => {
  test("parsePs reads start times (lstart) when listed", () => {
    const ps = parsePs("  42     1 ttys001 claude --resume x\n", "  42 Tue Dec 15 01:23:45 2026     2.1.346\n");
    expect(ps).toEqual([
      {
        pid: 42,
        ppid: 1,
        tty: "ttys001",
        comm: "2.1.346",
        args: "claude --resume x",
        started: "Tue Dec 15 01:23:45 2026",
      },
    ]);
  });

  test("parsePs joins the args and ucomm listings (both may contain spaces)", () => {
    const args = `  100     1 ttys003  claude --resume ${S1}\n  200   100 ??       /Applications/Visual Studio Code.app/Contents/MacOS/Electron\n`;
    const comm = "  100 claude\n  200 Code Helper (Renderer)\n";
    expect(parsePs(args, comm)).toEqual([
      { pid: 100, ppid: 1, tty: "ttys003", comm: "claude", args: `claude --resume ${S1}` },
      {
        pid: 200,
        ppid: 100,
        comm: "Code Helper (Renderer)",
        args: "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
      },
    ]);
  });

  test("isClaudeCli", () => {
    expect(isClaudeCli({ comm: "claude", args: "claude" })).toBe(true);
    expect(isClaudeCli({ comm: "2.1.346", args: "/Users/x/.local/share/claude/versions/2.1.346 -c" })).toBe(true);
    expect(isClaudeCli({ comm: "node", args: "node /opt/homebrew/bin/claude --resume x" })).toBe(true);
    expect(isClaudeCli({ comm: "Claude", args: "/Applications/Claude.app/Contents/MacOS/Claude" })).toBe(false);
    expect(isClaudeCli({ comm: "claude", args: "claude mcp serve" })).toBe(false);
    expect(isClaudeCli({ comm: "zsh", args: "-zsh" })).toBe(false);
    expect(isClaudeCli({ comm: "node", args: "node server.js" })).toBe(false);
  });

  test("sessionIdsInArgs", () => {
    expect(sessionIdsInArgs(`claude --resume ${S1} --fork-session --session-id ${S2}`)).toEqual([S1, S2]);
    expect(sessionIdsInArgs(`claude -r ${S1}`)).toEqual([S1]);
    expect(sessionIdsInArgs(`claude --resume=${S2}`)).toEqual([S2]);
    expect(sessionIdsInArgs("claude --resume --verbose")).toEqual([]);
    expect(sessionIdsInArgs("claude -c")).toEqual([]);
  });

  test("appOf reads the terminal app off the parent chain", () => {
    const procs = table([
      { pid: 200, ppid: 11, tty: "ttys003", comm: "claude", args: "claude" },
      { pid: 201, ppid: 22, tty: "ttys004", comm: "claude", args: "claude" },
      { pid: 300, ppid: 1, comm: "sshd", args: "sshd: alex@ttys009" },
      { pid: 301, ppid: 300, comm: "claude", args: "claude" },
      { pid: 302, ppid: 1, comm: "claude", args: "claude" },
    ]);
    const by = new Map(procs.map((p) => [p.pid, p] as const));
    expect(appOf(200, by)).toBe("Warp");
    expect(appOf(201, by)).toBe("iTerm");
    expect(appOf(301, by)).toBe("SSH");
    expect(appOf(100, by)).toBe("tmux");
    expect(appOf(302, by)).toBeUndefined();
  });
});

describe("detectElsewhere", () => {
  const panes = new Map([[100, "thr_a"]]);

  test("same session in ccx's window and in Warp: duplicate; argv and hook pids both match", () => {
    const threads = [
      thread("thr_a", { sessionIds: [S1], activeSessionId: S1 }),
      thread("thr_b", { sessionIds: [S2], activeSessionId: S2, unmanaged: true }),
    ];
    const processes = table([
      { pid: 200, ppid: 11, tty: "ttys003", comm: "claude", args: `claude --resume ${S1}` },
      { pid: 201, ppid: 22, tty: "ttys004", comm: "claude", args: "claude -c" },
    ]);
    const found = detectElsewhere({ threads, processes, panes, hookPids: new Map([[201, S2]]), now: 5 });
    expect(found.get("thr_a")).toEqual({
      pid: 200,
      pids: [200],
      sessionId: S1,
      tty: "ttys003",
      app: "Warp",
      duplicate: true,
      since: 5,
      processes: [{ pid: 200, started: "", sessionId: S1 }],
    });
    expect(found.get("thr_b")).toMatchObject({ pid: 201, app: "iTerm", duplicate: false, sessionId: S2 });
  });

  test("only inside ccx → nothing; two outside → duplicate; `since` is kept across scans", () => {
    const threads = [thread("thr_a", { sessionIds: [S1], activeSessionId: S1 })];
    expect(detectElsewhere({ threads, processes: table(), panes, hookPids: new Map(), now: 1 }).size).toBe(0);
    // ccx's window is not running claude here (e.g. dormant): only the two outside processes.
    const two = table([
      { pid: 200, ppid: 11, tty: "ttys003", comm: "claude", args: `claude --resume ${S1}` },
      { pid: 201, ppid: 22, tty: "ttys004", comm: "claude", args: `claude -r ${S1}` },
    ]).filter((p) => p.pid !== 100);
    const noCcx = new Map<number, string>();
    const first = detectElsewhere({ threads, processes: two, panes: noCcx, hookPids: new Map(), now: 7 });
    expect(first.get("thr_a")).toMatchObject({ pids: [200, 201], duplicate: true, since: 7 });
    const again = detectElsewhere({
      threads,
      processes: two,
      panes: noCcx,
      hookPids: new Map(),
      now: 9,
      previous: first,
    });
    expect(again.get("thr_a")?.since).toBe(7);
  });

  test("a fork (`--resume A --fork-session`) writes its own session, not A; hooks win over argv", () => {
    const threads = [thread("thr_a", { sessionIds: [S1], activeSessionId: S1 })];
    const noCcx = new Map<number, string>();
    const forked = table([
      {
        pid: 300,
        ppid: 11,
        tty: "ttys003",
        comm: "claude",
        args: `claude --resume ${S1} --fork-session --session-id ${S2}`,
      },
      { pid: 301, ppid: 22, tty: "ttys004", comm: "claude", args: `claude --resume ${S1} --fork-session` },
    ]).filter((p) => p.pid !== 100);
    expect(detectElsewhere({ threads, processes: forked, panes: noCcx, hookPids: new Map(), now: 1 }).size).toBe(0);
    // A plain resume of S1 whose hooks say it now writes S2 (e.g. /branch) is not S1's writer either.
    const resumed = table([
      { pid: 302, ppid: 11, tty: "ttys003", comm: "claude", args: `claude --resume ${S1}` },
    ]).filter((p) => p.pid !== 100);
    expect(
      detectElsewhere({ threads, processes: resumed, panes: noCcx, hookPids: new Map([[302, S2]]), now: 1 }).size,
    ).toBe(0);
    expect(writtenSessionsInArgs(`claude --resume ${S1} --fork-session --session-id=${S2}`)).toEqual([S2]);
    expect(writtenSessionsInArgs(`claude -r ${S1}`)).toEqual([S1]);
  });

  test("a claude in another ccx thread's window or for an unknown session is not this thread's", () => {
    const threads = [thread("thr_a", { sessionIds: [S1], activeSessionId: S1 }), thread("thr_c")];
    const processes = table([
      { pid: 400, ppid: 50, comm: "zsh", args: "-zsh" },
      { pid: 401, ppid: 400, comm: "claude", args: `claude --resume ${S2}` },
    ]);
    const found = detectElsewhere({
      threads,
      processes,
      panes: new Map([...panes, [400, "thr_c"]]),
      hookPids: new Map(),
      now: 1,
    });
    expect(found.size).toBe(0);
  });
});

describe("ElsewhereTracker", () => {
  const STARTED = "Tue Dec 15 01:00:00 2026";
  /** Pids of processes this test spawned: listed only while alive (an exited one leaves the fake table). */
  const ours = new Set<number>();

  function setup(processes: () => ProcessInfo[]) {
    const clock = new ManualClock(1_000);
    const store = createStore({ path: ":memory:", clock });
    const bus = new InMemoryEventBus({ clock });
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));
    store.insertProject({ id: "prj_1", name: "p", repoPath: "/repo", createdAt: 1, pinned: false });
    store.insertThread(thread("thr_a"));
    for (const [id, at] of [
      [S2, 1],
      [S1, 2],
    ] as const) {
      store.upsertSession({
        id,
        threadId: "thr_a",
        transcriptPath: "",
        cwd: "/repo",
        startedAt: at,
        source: "startup",
      });
    }
    store.updateThread("thr_a", { activeSessionId: S1 });
    const calls: string[] = [];
    const windows: TmuxWindowInfo[] = [
      { name: "thr_a", index: 1, paneDead: false, panePid: 100, managed: true, ccxKind: "thread" },
    ];
    const tracker = new ElsewhereTracker({
      store,
      bus,
      clock,
      tmux: { listWindows: async () => windows, serverRunning: async () => true },
      processes: { list: async () => processes().filter((p) => !ours.has(p.pid) || systemKiller.alive(p.pid)) },
      killer: systemKiller,
      threads: {
        openThread: async (id) => {
          calls.push(`open ${id}`);
        },
        adoptThread: async (id, opts) => {
          calls.push(`adopt ${id} ${JSON.stringify(opts)}`);
          return store.getThread(id) as Thread;
        },
      },
      intervalMs: 0,
      killGraceMs: 300,
    });
    return { store, events, tracker, calls };
  }

  /** A real process of ours, presented to the tracker as `claude --resume S1` in Warp. */
  function ourSleep(ignoreTerm = false): { proc: ReturnType<typeof Bun.spawn>; info: ProcessInfo } {
    const proc = Bun.spawn(
      ignoreTerm ? ["/bin/sh", "-c", "trap '' TERM; while :; do sleep 1; done"] : ["/bin/sleep", "30"],
      { stdout: "ignore", stderr: "ignore" },
    );
    ours.add(proc.pid);
    return {
      proc,
      info: {
        pid: proc.pid,
        ppid: 11,
        tty: "ttys003",
        comm: "claude",
        args: `claude --resume ${S1}`,
        started: STARTED,
      },
    };
  }
  const confirm = (pid: number, sessionId = S1, started = STARTED) => [{ pid, started, sessionId }];

  test("scan sets and clears Thread.openElsewhere with thread.updated", async () => {
    let extra: ProcessInfo[] = [{ pid: 999_001, ppid: 11, tty: "ttys003", comm: "claude", args: `claude -r ${S1}` }];
    const s = setup(() => table(extra));
    await s.tracker.scan();
    expect(s.store.getThread("thr_a")?.openElsewhere).toMatchObject({ pid: 999_001, app: "Warp", duplicate: true });
    // Every process carries the session it writes (what a take over confirms).
    expect(s.store.getThread("thr_a")?.openElsewhere?.processes).toEqual([
      { pid: 999_001, started: "", sessionId: S1 },
    ]);
    const n = s.events.length;
    await s.tracker.scan();
    expect(s.events.length).toBe(n); // unchanged: nothing published
    extra = [];
    await s.tracker.scan();
    expect(s.store.getThread("thr_a")?.openElsewhere).toBeUndefined();
    expect(s.events.at(-1)?.type).toBe("thread.updated");
  });

  test("hook-reported pids count (plain `claude -c` in another terminal)", async () => {
    const s = setup(() => table([{ pid: 999_002, ppid: 22, tty: "ttys004", comm: "claude", args: "claude -c" }]));
    s.tracker.notePid(999_002, S1);
    await s.tracker.scan();
    expect(s.store.getThread("thr_a")?.openElsewhere).toMatchObject({ pid: 999_002, app: "iTerm" });
    expect(s.tracker.pidsOf(S1)).toEqual([999_002]);
  });

  test("takeover: SIGTERM our own process, wait, resume in ccx; nothing to take over → 409", async () => {
    const { proc, info } = ourSleep();
    const s = setup(() => table([info]));
    const res = await s.tracker.takeover("thr_a", confirm(proc.pid));
    expect(res.killedPids).toEqual([proc.pid]);
    expect(await proc.exited).not.toBe(0);
    expect(proc.signalCode).toBe("SIGTERM");
    expect(s.calls).toEqual(["open thr_a"]);
    expect(res.thread.openElsewhere).toBeUndefined();
    await expect(s.tracker.takeover("thr_a", confirm(proc.pid))).rejects.toBeInstanceOf(CcxError);
  });

  test("QA P0: a process list that cannot be read is unknown: openElsewhere stays, take over ends nothing", async () => {
    const { proc, info } = ourSleep();
    let failing = false;
    const s = setup(() => {
      if (failing) throw new Error("ps failed (exit 1)");
      return table([info]);
    });
    expect(await s.tracker.scan()).toBe(true);
    expect(s.store.getThread("thr_a")?.openElsewhere?.pids).toEqual([proc.pid]);
    failing = true;
    expect(await s.tracker.scan()).toBe(false);
    // Not cleared: "could not look" is not "closed elsewhere".
    expect(s.store.getThread("thr_a")?.openElsewhere?.pids).toEqual([proc.pid]);
    const err = await s.tracker.takeover("thr_a", confirm(proc.pid)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("writers_unknown");
    expect(systemKiller.alive(proc.pid)).toBe(true);
    expect(s.calls).toEqual([]);
    proc.kill();
  });

  test("a confirmation must name the start time and session of every process (400)", async () => {
    const { proc, info } = ourSleep();
    const s = setup(() => table([info]));
    const noSession = await s.tracker.takeover("thr_a", [{ pid: proc.pid, started: STARTED }]).catch((e) => e);
    expect((noSession as CcxError).code).toBe("bad_request");
    const noStart = await s.tracker.takeover("thr_a", confirm(proc.pid, S1, "")).catch((e) => e);
    expect((noStart as CcxError).code).toBe("bad_request");
    expect(proc.killed).toBe(false);
    // A process the process table gives no start time for is never taken over.
    const anon = setup(() => table([{ ...info, started: undefined } as unknown as ProcessInfo]));
    const err = await anon.tracker.takeover("thr_a", confirm(proc.pid)).catch((e) => e);
    expect((err as CcxError).code).toBe("conflict");
    expect(proc.killed).toBe(false);
    proc.kill();
    await proc.exited;
  });

  test("takeover escalates to SIGKILL; an unmanaged thread is adopted without the quiet check", async () => {
    const { proc, info } = ourSleep(true);
    await Bun.sleep(100); // let the trap install
    const s = setup(() => table([info]));
    s.store.updateThread("thr_a", { unmanaged: true });
    const res = await s.tracker.takeover("thr_a", confirm(proc.pid));
    expect(res.killedPids).toEqual([proc.pid]);
    await proc.exited;
    expect(proc.signalCode).toBe("SIGKILL");
    expect(s.calls).toEqual([`adopt thr_a ${JSON.stringify({ force: true, skipQuietCheck: true })}`]);
  });

  test("takeover ends only the confirmed processes: a changed set is 409 and nothing is signalled", async () => {
    const { proc, info } = ourSleep();
    const other = {
      pid: 999_005,
      ppid: 22,
      tty: "ttys004",
      comm: "claude",
      args: `claude --resume ${S1}`,
      started: STARTED,
    };
    const s = setup(() => table([info, other]));
    await s.tracker.scan();
    expect(s.store.getThread("thr_a")?.openElsewhere?.processes).toHaveLength(2);
    // The user confirmed only the first one (the second appeared later).
    const err = await s.tracker.takeover("thr_a", confirm(proc.pid)).catch((e: unknown) => e);
    expect((err as CcxError).code).toBe("conflict");
    expect((err as CcxError).message).toContain("confirm again");
    expect(proc.killed).toBe(false);
    expect(s.calls).toEqual([]);
    proc.kill();
    await proc.exited;
  });

  test("the confirmed pid now writes another session of the thread: 409, nothing signalled", async () => {
    const { proc, info } = ourSleep();
    const s = setup(() => table([{ ...info, args: "claude -c" }]));
    s.tracker.notePid(proc.pid, S1);
    await s.tracker.scan();
    expect(s.store.getThread("thr_a")?.openElsewhere?.processes).toEqual(confirm(proc.pid, S1));
    // Same process (pid, start time, argv) switched to S2 (/resume inside claude) before the user confirmed.
    s.tracker.notePid(proc.pid, S2);
    const err = await s.tracker.takeover("thr_a", confirm(proc.pid, S1)).catch((e: unknown) => e);
    expect((err as CcxError).code).toBe("conflict");
    expect(proc.killed).toBe(false);
    expect(s.store.getThread("thr_a")?.openElsewhere?.processes).toEqual(confirm(proc.pid, S2));

    // …or switches between the re-detection and the signal: the last check before signalling catches it.
    let lists = 0;
    const racing = setup(() => {
      if (++lists === 2) racing.tracker.notePid(proc.pid, S2);
      return table([{ ...info, args: "claude -c" }]);
    });
    racing.tracker.notePid(proc.pid, S1);
    const late = await racing.tracker.takeover("thr_a", confirm(proc.pid, S1)).catch((e: unknown) => e);
    expect((late as CcxError).code).toBe("conflict");
    expect(proc.killed).toBe(false);
    expect(racing.calls).toEqual([]);
    proc.kill();
    await proc.exited;
  });

  test("takeover: the destination is checked before any signal; a terminal resumes the taken session", async () => {
    const { proc, info } = ourSleep();
    const s = setup(() => table([info]));
    const prepared: string[] = [];
    const busy = new ElsewhereTracker({
      ...(s.tracker as unknown as { deps: ConstructorParameters<typeof ElsewhereTracker>[0] }).deps,
      threads: {
        openThread: async () => {},
        prepareTakeover: async (id, sid) => {
          prepared.push(`${id} ${sid}`);
          throw new CcxError("conflict", "terminal busy");
        },
      },
    });
    await expect(busy.takeover("thr_a", confirm(proc.pid))).rejects.toThrow("terminal busy");
    expect(prepared).toEqual([`thr_a ${S1}`]);
    expect(proc.killed).toBe(false);
    const resumed: string[] = [];
    const ok = new ElsewhereTracker({
      ...(s.tracker as unknown as { deps: ConstructorParameters<typeof ElsewhereTracker>[0] }).deps,
      threads: {
        openThread: async () => {},
        prepareTakeover: async () => {},
        resumeAfterTakeover: async (id, sid) => {
          resumed.push(`${id} ${sid}`);
        },
      },
    });
    expect((await ok.takeover("thr_a", confirm(proc.pid))).killedPids).toEqual([proc.pid]);
    await proc.exited;
    expect(resumed).toEqual([`thr_a ${S1}`]);
  });

  test("another writer that shows up while the confirmed one exits: nothing is resumed, the hold stays", async () => {
    const { proc, info } = ourSleep();
    const late = {
      pid: 999_007,
      ppid: 22,
      tty: "ttys004",
      comm: "claude",
      args: `claude --resume ${S1}`,
      started: STARTED,
    };
    const s = setup(() => (systemKiller.alive(proc.pid) ? table([info]) : table([late])));
    const holds: string[] = [];
    const tracker = new ElsewhereTracker({
      ...(s.tracker as unknown as { deps: ConstructorParameters<typeof ElsewhereTracker>[0] }).deps,
      threads: {
        openThread: async (id) => {
          s.calls.push(`open ${id}`);
        },
        holdChanged: (id, held) => holds.push(`${id} ${held}`),
      },
    });
    const err = await tracker.takeover("thr_a", confirm(proc.pid)).catch((e: unknown) => e);
    expect((err as CcxError).code).toBe("conflict");
    expect((err as CcxError).message).toContain("another claude");
    expect(proc.signalCode).toBe("SIGTERM");
    expect(s.calls).toEqual([]);
    expect(holds).toEqual([]);
    expect(s.store.getThread("thr_a")?.openElsewhere?.pids).toEqual([999_007]);
  });

  test("takeover never signals a pid whose start time changed (pid reuse), and never resumes over it", async () => {
    const { proc, info } = ourSleep(true);
    await Bun.sleep(100);
    let n = 0;
    // Scan + identity check before SIGTERM see the original; afterwards the pid "belongs to another process"
    // (another claude on the same session: a new writer).
    const s = setup(() => (n++ < 2 ? table([info]) : table([{ ...info, started: "Tue Dec 15 01:00:09 2026" }])));
    const err = await s.tracker.takeover("thr_a", confirm(proc.pid)).catch((e: unknown) => e);
    expect((err as CcxError).code).toBe("conflict"); // the reused pid writes the session now: not resumed
    expect(s.calls).toEqual([]);
    await Bun.sleep(400);
    expect(proc.signalCode).toBeNull(); // no SIGKILL: the pid no longer matched (it ignores TERM)
    proc.kill("SIGKILL");
    await proc.exited;
  });

  test("a confirmed pid whose command line changed is not signalled at all (409)", async () => {
    const { proc, info } = ourSleep();
    let n = 0;
    const s = setup(() => (n++ === 0 ? table([info]) : table([{ ...info, args: "something else" }])));
    const err = await s.tracker.takeover("thr_a", confirm(proc.pid)).catch((e: unknown) => e);
    expect((err as CcxError).code).toBe("conflict");
    expect(proc.killed).toBe(false);
    expect(s.calls).toEqual([]);
    proc.kill();
    await proc.exited;
  });

  test("concurrent take overs of one thread run one after the other", async () => {
    const { proc, info } = ourSleep();
    const s = setup(() => table([info]));
    const [a, b] = await Promise.allSettled([
      s.tracker.takeover("thr_a", confirm(proc.pid)),
      s.tracker.takeover("thr_a", confirm(proc.pid)),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected"); // the second sees nothing open elsewhere any more
    expect(s.calls).toEqual(["open thr_a"]);
  });
});

test.if(process.platform === "darwin")(
  "a process list never repeats an old command line for a shell or a claude",
  async () => {
    // Interpreters exec into other programs without a new pid: listed as they are now, every time.
    const child = Bun.spawn(
      ["/bin/bash", "-c", "read x; exec -a claude /bin/bash -c 'read y; :' claude --resume s-1"],
      {
        stdin: "pipe",
      },
    );
    try {
      const argsOf = async () => (await systemProcessLister.list()).find((p) => p.pid === child.pid)?.args;
      expect(await argsOf()).toStartWith("/bin/bash -c read x");
      child.stdin.write("\n");
      child.stdin.flush();
      const deadline = Date.now() + 5000;
      while (!(await argsOf())?.startsWith("claude ") && Date.now() < deadline) await Bun.sleep(20);
      expect(await argsOf()).toBe("claude -c read y; : claude --resume s-1");
    } finally {
      child.kill();
    }
  },
);
