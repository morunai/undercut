/** Terminals of no project (Project.home), and moving a terminal in and out of projects. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { projectForCwd } from "../hooks/unmanaged";
import { createIdProvider } from "../ids";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import { fakeClaudeBin, tempDir } from "../testing";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket, tmuxRaw } from "../tmux/testkit";
import { DaemonThreadService } from "./service";
import { ensureTerminalFiles } from "./terminal";

setDefaultTimeout(30_000);

const socket = privateSocket("home");
let home: string;
let store: SqliteStore;
let events: BusEvent[];
let svc: DaemonThreadService;

beforeEach(() => {
  home = realpathSync(tempDir("home-"));
  mkdirSync(join(home, "shop"));
  store = createStore({ path: ":memory:", clock: systemClock });
  const bus = new InMemoryEventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  const ccxHome = tempDir("home-ccx-");
  svc = new DaemonThreadService({
    store,
    bus,
    clock: systemClock,
    ids: createIdProvider({ clock: systemClock }),
    tmux: createTmuxServer({ socket, sessionName: "home", submitDelayMs: 30 }),
    worktrees: createWorktreeManager(),
    home,
    launch: {
      claudeBin: fakeClaudeBin(),
      daemonUrl: "http://127.0.0.1:1",
      home: ccxHome,
      terminal: ensureTerminalFiles(ccxHome),
      shell: "/bin/sh",
    },
    trustProbe: false,
  });
});
afterEach(() => killTestServer(socket));

const refusal = async (run: () => unknown) => {
  try {
    await run();
  } catch (err) {
    return err instanceof CcxError ? err.code : `unexpected ${String(err)}`;
  }
};
const pid = (id: string) => tmuxRaw(socket, "list-panes", "-t", `home:${id}`, "-F", "#{pane_pid}").trim();

describe("terminals of no project", () => {
  test("they start in the home folder, all in one place, and claim nothing in it", async () => {
    const a = await svc.createThread({ home: true, kind: "terminal" });
    const b = await svc.createThread({ home: true, kind: "terminal" });
    expect(a.project).toMatchObject({ home: true, repoPath: home, name: "Terminals" });
    expect(b.project.id).toBe(a.project.id);
    expect(a.thread.cwd).toBe(home);
    expect(events.filter((e) => e.type === "project.created")).toHaveLength(1);
    expect(projectForCwd(store, join(home, "shop"))).toBeUndefined();
    expect(await refusal(() => svc.createThread({ home: true }))).toBe("bad_request");
    expect(await refusal(() => svc.createThread({ home: true, kind: "terminal" }, { spawnedBy: a.thread.id }))).toBe(
      "bad_request",
    );
  });

  test("a thread Claude starts is nested under the one that asked, unless it is to stand alone or is elsewhere", async () => {
    store.insertProject(makeProject({ id: "prj_w", repoPath: join(home, "w"), kind: "workspace" }));
    store.insertProject(makeProject({ id: "prj_x", repoPath: join(home, "x"), kind: "workspace" }));
    mkdirSync(join(home, "w"), { recursive: true });
    mkdirSync(join(home, "x"), { recursive: true });
    const make = async (projectId: string, by?: string, topLevel?: true) =>
      (await svc.createThread({ projectId, ...(topLevel ? { topLevel } : {}) }, by ? { spawnedBy: by } : {})).thread;
    // One spawn per 20 s and thread (mcp-caps.ts): each has a lead of its own.
    const lead = async () => (await make("prj_w")).id;
    const [a, b, c] = [await lead(), await lead(), await lead()];
    expect(store.getThread(a)?.parentThreadId).toBeUndefined();
    expect(await make("prj_w", a)).toMatchObject({ parentThreadId: a, spawnedBy: a, kind: "task" });
    expect(await make("prj_w", b, true)).toMatchObject({ spawnedBy: b });
    expect(store.listThreads({ parentThreadId: b })).toEqual([]);
    expect((await make("prj_x", c)).parentThreadId).toBeUndefined();
  });

  test("a home folder that is a project already takes them", async () => {
    store.insertProject(makeProject({ id: "prj_mine", repoPath: home, kind: "workspace" }));
    const { project } = await svc.createThread({ home: true, kind: "terminal" });
    expect(project.id).toBe("prj_mine");
    expect(project.home).toBeUndefined();
  });

  test("a terminal moves out of its project and group and back; its shell goes on where it is", async () => {
    const { project } = await svc.createProject({ repoPath: join(home, "shop") });
    const group = svc.createGroup(project.id, { name: "Servers" });
    const { thread } = await svc.createThread({ projectId: project.id, kind: "terminal", groupId: group.id });
    const shell = pid(thread.id);
    expect(shell).not.toBe("");

    const out = svc.updateThread(thread.id, { projectId: null });
    expect(store.getProject(out.projectId)?.home).toBe(true);
    expect(out.groupId).toBeUndefined();
    expect(out.cwd).toBe(join(home, "shop"));
    expect(events.at(-1)).toMatchObject({ type: "thread.updated", payload: { thread: { projectId: out.projectId } } });
    expect(svc.updateThread(thread.id, { projectId: null }).projectId).toBe(out.projectId);

    const back = svc.updateThread(thread.id, { projectId: project.id, groupId: group.id });
    expect(back).toMatchObject({ projectId: project.id, groupId: group.id });
    expect(pid(thread.id)).toBe(shell);
  });

  test("what belongs to its checkout stays, and so does a terminal with threads below it", async () => {
    const { project } = await svc.createProject({ repoPath: join(home, "shop") });
    const add = (t: Parameters<typeof makeThread>[0]) =>
      store.insertThread(makeThread({ projectId: project.id, ...t }));
    add({ id: "thr_claude", kind: "task" });
    add({ id: "thr_term", kind: "terminal" });
    add({ id: "thr_fork", kind: "fork", parentThreadId: "thr_term" });
    const before = store.listThreads({});
    for (const id of ["thr_claude", "thr_term", "thr_fork"]) {
      expect(await refusal(() => svc.updateThread(id, { projectId: null }))).toBe("conflict");
    }
    expect(await refusal(() => svc.updateThread("thr_term", { projectId: "prj_none" }))).toBe("not_found");
    expect(store.listThreads({})).toEqual(before);
  });
});
