import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type ProcessReader, processReader, TICK_MS } from "../system/processes";
import { tempDir } from "../testing";
import type { TmuxOverview } from "./adapter";
import { MAX_AGE_MS, TmuxFeed } from "./feed";
import { type CliTmuxServer, createTmuxServer } from "./server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "./testkit";

const native = processReader() ? describe : describe.skip;

let run = 0;
let socket: string;
let tmux: CliTmuxServer;
let feed: TmuxFeed;
let listings: number;
let skew: number;
let dir: string;

beforeEach(async () => {
  socket = privateSocket(`feed${++run}`);
  dir = realpathSync(tempDir("feed-"));
  tmux = createTmuxServer({ socket, sessionName: "ccx" });
  await tmux.configureServer({ paneDiedCommand: "" });
  listings = 0;
  skew = 0;
  feed = new TmuxFeed({
    tmux: {
      overview: () => {
        listings++;
        return tmux.overview();
      },
      panePaths: () => tmux.panePaths(),
      released: () => tmux.released(),
    },
    now: () => performance.now() + skew,
  });
});

afterEach(() => killTestServer(socket));

/** Longer than two jobs of one tick share a look at the processes (TICK_MS). */
const nextTick = () => Bun.sleep(TICK_MS + 10);
const window = async (name: string) => (await feed.listWindows()).find((w) => w.name === name);
/** The feed has seen the windows as they are and does not need tmux for them any more. */
const settled = () =>
  waitUntil(async () => {
    await feed.listWindows();
    const before = listings;
    await nextTick();
    await feed.listWindows();
    return listings === before;
  });

test("says what tmux says", async () => {
  expect(await feed.serverRunning()).toBe(true);
  await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
  await tmux.newWindow("trm_b", dir, {}, ["/bin/sh", "-c", "exit 3"], { kind: "aux" });
  await waitUntil(async () => (await tmux.listWindows()).some((w) => w.paneDead));
  const windows = await waitUntil(async () => {
    const list = await feed.listWindows();
    return list.some((w) => w.paneDeadStatus === 3) && list;
  });
  expect(windows).toEqual(await tmux.listWindows());
  // The session's own window, and `sleep`; the ended shell holds no pty.
  expect(await feed.livePanes()).toBe(2);
  await waitUntil(async () => (await feed.panePaths()).get((await window("thr_a"))?.paneId ?? "") === dir);
});

test("no server: nothing runs, and a server that starts later is found", async () => {
  killTestServer(socket);
  expect(await feed.serverRunning()).toBe(false);
  expect(await feed.listWindows()).toEqual([]);
  expect(await feed.livePanes()).toBe(0);
  await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
  expect(await window("thr_a")).toBeDefined();
});

native("asks tmux only when something may have changed", () => {
  test("one listing serves every call while the same processes run, up to MAX_AGE_MS", async () => {
    await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
    await settled();
    const before = listings;
    for (let i = 0; i < 20; i++) {
      expect((await window("thr_a"))?.paneDead).toBe(false);
      expect(await feed.serverRunning()).toBe(true);
      await feed.panePaths();
    }
    expect(listings).toBe(before);
    // Nothing shows that a window was renamed by hand: the next listing does.
    tmuxRaw(socket, "rename-window", "-t", "=ccx:=thr_a", "thr_b");
    expect(await window("thr_b")).toBeUndefined();
    skew += MAX_AGE_MS;
    expect(await window("thr_b")).toBeDefined();
  });

  test("a program that exits, a window killed or respawned by hand: seen on the next tick", async () => {
    await tmux.newWindow("thr_a", dir, {}, ["/bin/sh", "-c", "read x; exit 7"]);
    await tmux.newWindow("thr_b", dir, {}, ["/bin/sleep", "60"]);
    await settled();
    tmuxRaw(socket, "send-keys", "-t", "=ccx:=thr_a", "Enter");
    await waitUntil(async () => (await tmux.listWindows()).some((w) => w.paneDead));
    await nextTick();
    expect(await window("thr_a")).toMatchObject({ paneDead: true, paneDeadStatus: 7 });
    await settled();
    tmuxRaw(socket, "respawn-pane", "-t", "=ccx:=thr_a", "/bin/sleep", "60");
    await nextTick();
    expect((await window("thr_a"))?.paneDead).toBe(false);
    await settled();
    tmuxRaw(socket, "kill-window", "-t", "=ccx:=thr_b");
    await waitUntil(async () => (await window("thr_b")) === undefined, 1000);
  });

  test("a shell that ended while its background job holds the terminal: listed until tmux calls it dead", async () => {
    const hold = join(dir, "hold");
    await tmux.newWindow("thr_a", dir, {}, [
      "/bin/sh",
      "-c",
      `trap '' HUP; (while [ ! -e "${hold}" ]; do sleep 0.05; done) & exit 5`,
    ]);
    const pid = (await window("thr_a"))?.panePid as number;
    await waitUntil(() => processReader()?.table().get(pid) === undefined);
    // tmux still says alive; that answer must not be kept.
    const before = listings;
    const states = [await window("thr_a"), await window("thr_a")].map((w) => w?.paneDead);
    if (states[1] === false) expect(listings).toBe(before + 2);
    mkdirSync(hold);
    await waitUntil(async () => (await window("thr_a"))?.paneDead);
    expect((await window("thr_a"))?.paneDeadStatus).toBe(5);
  });

  test("a lazy placeholder that becomes the program (same process) is seen running", async () => {
    await tmux.newLazyWindow({
      name: "thr_lazy",
      cwd: dir,
      launch: { cmd: ["/bin/sleep", "60"], env: {}, cwd: dir },
    } as Parameters<CliTmuxServer["newLazyWindow"]>[0]);
    await waitUntil(async () => (await window("thr_lazy"))?.lazy);
    await settled();
    const pid = (await window("thr_lazy"))?.panePid as number;
    await tmux.release("thr_lazy");
    await waitUntil(() => processReader()?.args(pid) === "/bin/sleep 60");
    await nextTick();
    expect(await window("thr_lazy")).toMatchObject({ lazy: false, panePid: pid, paneDead: false });
  });

  test("a placeholder the daemon released is not called lazy again, though its process still looks the same", async () => {
    await tmux.newLazyWindow({
      name: "thr_lazy",
      cwd: dir,
      launch: { cmd: ["/bin/sleep", "60"], env: {}, cwd: dir },
    } as Parameters<CliTmuxServer["newLazyWindow"]>[0]);
    await waitUntil(async () => (await window("thr_lazy"))?.lazy);
    // The processes as they are now, for good: the moment between the release and the exec, made to last.
    const pid = (await tmux.serverPid()) as number;
    const children = processReader()?.childrenOf(pid) ?? [];
    const args = new Map(children.map((c) => [c.pid, processReader()?.args(c.pid)]));
    let held: Promise<void> | undefined;
    const still = new TmuxFeed({
      tmux: {
        overview: async () => {
          listings++;
          const seen = await tmux.overview();
          await held;
          return seen;
        },
        panePaths: () => tmux.panePaths(),
        released: () => tmux.released(),
      },
      processes: () => ({ childrenOf: () => children, args: (p: number) => args.get(p) }) as unknown as ProcessReader,
      now: () => performance.now() + skew,
    });
    const lazy = async () => (await still.listWindows()).find((w) => w.name === "thr_lazy")?.lazy;
    await lazy();
    expect(await lazy()).toBe(true);
    const before = listings;
    expect(await lazy()).toBe(true);
    expect(listings).toBe(before);
    // A listing that tmux answered before the release and that arrives after it is not kept either.
    let arrive = () => {};
    held = new Promise<void>((ok) => {
      arrive = ok;
    });
    skew += MAX_AGE_MS;
    const early = lazy();
    await waitUntil(() => listings === before + 1);
    await Bun.sleep(100);
    expect(await tmux.tryRelease("thr_lazy")).toBe(true);
    const late = lazy();
    held = undefined;
    arrive();
    expect(await early).toBe(true);
    expect(await late).toBe(false);
    const after = listings;
    expect(await lazy()).toBe(false);
    expect(listings).toBe(after);
  });

  test("a window split by hand: the active pane may change without a trace, so every call lists", async () => {
    await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
    await settled();
    const first = (await window("thr_a"))?.paneId;
    tmuxRaw(socket, "split-window", "-t", "=ccx:=thr_a", "/bin/sleep", "60");
    await nextTick();
    const second = (await window("thr_a"))?.paneId;
    expect(second).not.toBe(first);
    tmuxRaw(socket, "select-pane", "-t", first as string);
    await nextTick();
    expect((await window("thr_a"))?.paneId).toBe(first as string);
  });

  test("the folder of a pane is the one of its foreground job", async () => {
    mkdirSync(join(dir, "sub"));
    await tmux.newWindow("thr_a", dir, {}, ["/bin/sh", "-c", "read x; cd sub; read y"]);
    await settled();
    const pane = (await window("thr_a"))?.paneId as string;
    expect((await feed.panePaths()).get(pane)).toBe(dir);
    tmuxRaw(socket, "send-keys", "-t", pane, "Enter");
    await waitUntil(async () => (await feed.panePaths()).get(pane) === join(dir, "sub"));
    expect(await feed.panePaths()).toEqual(
      new Map([...(await tmux.panePaths())].filter(([id]) => id === pane)) as Map<string, string>,
    );
  });
});

test("without the process reader every call lists", async () => {
  const plain = new TmuxFeed({
    tmux: {
      overview: () => {
        listings++;
        return tmux.overview();
      },
      panePaths: () => tmux.panePaths(),
      released: () => tmux.released(),
    },
    processes: () => undefined,
  });
  await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
  for (let call = 1; call <= 3; call++) {
    expect((await plain.listWindows()).map((w) => w.name)).toEqual(["thr_a"]);
    expect(listings).toBe(call);
  }
  expect((await plain.panePaths()).size).toBeGreaterThan(0);
});

test("a call made while a listing is under way does not miss what happened since that began", async () => {
  await feed.listWindows();
  let release = () => {};
  const held = new Promise<void>((ok) => {
    release = ok;
  });
  let hold = true;
  const slow = new TmuxFeed({
    tmux: {
      overview: async () => {
        const seen = await tmux.overview();
        if (hold) await held;
        return seen;
      },
      panePaths: () => tmux.panePaths(),
      released: () => tmux.released(),
    },
  });
  const first = slow.listWindows();
  await Bun.sleep(100);
  await tmux.newWindow("thr_a", dir, {}, ["/bin/sleep", "60"]);
  const second = slow.listWindows();
  hold = false;
  release();
  expect(await first).toEqual([]);
  expect((await second).map((w) => w.name)).toEqual(["thr_a"]);
});

describe("stillServing", () => {
  test("true for the server that answered; false once it is gone, or its socket is another's", async () => {
    expect(feed.stillServing(1)).toBe(false);
    await feed.serverRunning();
    const pid = (await tmux.serverPid()) as number;
    expect(feed.stillServing(pid)).toBe(true);
    expect(feed.stillServing(pid + 1)).toBe(false);
    const path = tmuxRaw(socket, "display-message", "-p", "#{socket_path}");
    renameSync(path, `${path}-away`);
    expect(feed.stillServing(pid)).toBe(false);
    renameSync(`${path}-away`, path);
    expect(feed.stillServing(pid)).toBe(true);
    killTestServer(socket);
    await waitUntil(() => !feed.stillServing(pid));
  });

  test("a server whose process is gone is not vouched for, even with its socket still there", async () => {
    const gone: TmuxOverview = { pid: 2 ** 22 + 1, socketPath: dir, livePanes: 0, split: false, windows: [] };
    const f = new TmuxFeed({
      tmux: { overview: async () => gone, panePaths: async () => new Map(), released: () => 0 },
    });
    await f.serverRunning();
    expect(f.stillServing(gone.pid)).toBe(false);
  });
});
