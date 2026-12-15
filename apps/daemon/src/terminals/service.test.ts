/**
 * Child terminals against a real tmux server on a private socket (`ccx-test-<pid>-aux`), /bin/sh as the shell, and a
 * tiny bun TCP listener started inside a terminal for port detection. Never the default tmux server.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread, T0 } from "../store/fixtures";
import { tempDir } from "../testing";
import { type CliTmuxServer, createTmuxServer } from "../tmux/server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { parseLsofListen, parseProcessTree } from "./ports";
import { AuxTerminals } from "./service";

setDefaultTimeout(30_000);

const socket = privateSocket("aux");
const tmux: CliTmuxServer = createTmuxServer({ socket, sessionName: "ccx" });
let store: SqliteStore;
let events: BusEvent[];
let svc: AuxTerminals;
let folder: string;

beforeEach(async () => {
  await tmux.configureServer({ paneDiedCommand: "" });
  store = createStore({ path: ":memory:", clock: new ManualClock(T0) });
  const bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  folder = realpathSync(tempDir("aux-"));
  mkdirSync(join(folder, "web"));
  store.insertProject(makeProject({ repoPath: folder }));
  store.insertThread(makeThread({ cwd: folder, worktreePath: folder }));
  svc = new AuxTerminals({
    store,
    bus,
    ids: createIdProvider(),
    clock: new ManualClock(T0),
    tmux,
    shell: "/bin/sh",
    intervalMs: 0,
  });
});

afterAll(() => killTestServer(socket));

const types = () => events.map((e) => e.type);
const paneText = (id: string) => tmuxRaw(socket, "capture-pane", "-p", "-t", `=ccx:=${id}`);
const type = (id: string, line: string) =>
  tmuxRaw(socket, "send-keys", "-t", `=ccx:=${id}`, "-l", line, ";", "send-keys", "-t", `=ccx:=${id}`, "Enter");

async function freePort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

async function expectCode(p: Promise<unknown> | (() => unknown), code: CcxError["code"]): Promise<void> {
  const err = await (typeof p === "function" ? Promise.resolve().then(p) : p).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
}

describe("child terminals", () => {
  test("create a login shell window of kind aux in the thread's folder (or below it); list, rename", async () => {
    const t = await svc.create("thr_a");
    expect(t).toMatchObject({ threadId: "thr_a", title: "sh", cwd: folder, ports: [] });
    expect(t.id).toMatch(/^trm_/);
    const win = (await tmux.listWindows()).find((w) => w.name === t.id);
    expect(win?.ccxKind).toBe("aux");
    type(t.id, "echo here:$PWD:$CCX_TERMINAL_ID:x$CCX_THREAD_ID.");
    // No CCX_THREAD_ID: a claude typed there is not this thread's session.
    await waitUntil(() => paneText(t.id).replace(/\n/g, "").includes(`here:${folder}:${t.id}:x.`));

    const sub = await svc.create("thr_a", { cwd: join(folder, "web"), title: "Web" });
    expect(sub).toMatchObject({ cwd: join(folder, "web"), title: "Web", userTitle: true });
    await expectCode(svc.create("thr_a", { cwd: "/tmp" }), "bad_request");
    await expectCode(svc.create("thr_a", { cwd: "relative" }), "bad_request");
    await expectCode(svc.create("thr_a", { cwd: "lane_0123456789abcdef" }), "bad_request");
    await expectCode(svc.create("thr_nope"), "not_found");
    expect(svc.list("thr_a").terminals.map((x) => x.id)).toEqual([t.id, sub.id]);
    expect(svc.rename(t.id, "  Server\n")).toMatchObject({ title: "Server", userTitle: true });
    expect(types()).toEqual(["terminal.created", "terminal.created", "terminal.updated"]);
    expect(store.snapshot(1).terminals?.map((x) => x.id)).toEqual([t.id, sub.id]);
  });

  test("the monitor follows the foreground job and its listening ports; Thread.ports aggregates them", async () => {
    const t = await svc.create("thr_a");
    const port = await freePort();
    type(
      t.id,
      `exec_listener() { bun -e "Bun.listen({hostname:'127.0.0.1',port:${port},socket:{data(){}}});setInterval(()=>{},1000)"; }; exec_listener`,
    );
    await waitUntil(async () => {
      await svc.check();
      return store.getTerminal(t.id)?.ports.includes(port);
    }, 15_000);
    const now = store.getTerminal(t.id);
    expect(now?.command).toMatch(/^bun -e/);
    expect(now?.title).toBe(now?.command as string);
    expect(store.getThread("thr_a")?.ports).toEqual([port]);
    expect(types()).toContain("thread.updated");

    // A renamed terminal keeps its title; delete preview / delete stop the job.
    svc.rename(t.id, "API");
    expect(await svc.plan("thr_a")).toEqual([
      { terminalId: t.id, title: "API", running: true, command: now?.command as string, ports: [port] },
    ]);
    const res = await svc.delete(t.id);
    expect(res).toMatchObject({ terminalId: t.id, threadId: "thr_a", stopped: { running: true, ports: [port] } });
    expect((await tmux.listWindows()).some((w) => w.name === t.id)).toBe(false);
    expect(types()).toContain("terminal.deleted");
    await svc.check();
    expect(store.getThread("thr_a")?.ports).toBeUndefined();
    // The listener is gone with the window.
    await waitUntil(async () => {
      const c = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then(
        (s) => {
          s.end();
          return true;
        },
        () => false,
      );
      return !c;
    });
  });

  test("an ended shell is marked exited and restarted by open; a lost window is recreated by recover()", async () => {
    const t = await svc.create("thr_a");
    type(t.id, "exit 3");
    await waitUntil(async () => {
      await svc.check();
      return store.getTerminal(t.id)?.exited;
    });
    expect(store.getTerminal(t.id)?.lastExit).toMatchObject({ what: "shell", code: 3 });
    await svc.open(t.id);
    expect(store.getTerminal(t.id)?.exited).toBeUndefined();
    type(t.id, "echo alive-again");
    await waitUntil(() => paneText(t.id).includes("alive-again"));

    tmuxRaw(socket, "kill-window", "-t", `=ccx:=${t.id}`);
    const recovered = await svc.recover();
    expect(recovered).toEqual([{ terminalId: t.id, threadId: "thr_a", title: "sh" }]);
    expect(store.getTerminal(t.id)?.lastExit).toMatchObject({ what: "shell", reason: "recovery" });
    expect((await tmux.listWindows()).find((w) => w.name === t.id)?.paneDead).toBe(false);
    expect(await svc.recover()).toEqual([]);
  });

  test("closing a thread's terminals kills every window", async () => {
    const a = await svc.create("thr_a");
    const b = await svc.create("thr_a");
    const closed = await svc.closeForThread("thr_a");
    expect(closed.map((c) => c.terminalId)).toEqual([a.id, b.id]);
    const names = (await tmux.listWindows()).map((w) => w.name);
    expect(names).not.toContain(a.id);
    expect(names).not.toContain(b.id);
    expect(store.listTerminals("thr_a")).toEqual([]);
  });
});

describe("port probes", () => {
  test("parse ps and lsof output", () => {
    expect([...parseProcessTree(" 10 1\n 11 10\n 12 10\nbad\n")]).toEqual([
      [1, [10]],
      [10, [11, 12]],
    ]);
    expect([
      ...parseLsofListen("p10\nf5\nn*:3000\nf6\nn[::1]:5173\np11\nf3\nn127.0.0.1:5173\nn127.0.0.1:5173\n"),
    ]).toEqual([
      [10, [3000, 5173]],
      [11, [5173]],
    ]);
  });
});
