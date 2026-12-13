/**
 * End-to-end (SPEC §9 M2): a real daemon on an ephemeral 127.0.0.1 port with a temp CCX_HOME, the
 * private tmux socket and the fake claude, driven through the `ccx` CLI and raw HTTP hooks.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, Thread } from "@ccx/protocol";
import { runCli } from "../src/cli/run";
import { type Daemon, startDaemon } from "../src/daemon";
import type { BusEvent } from "../src/events";
import { fakeClaudeBin, tempDir, testTmuxSocket } from "../src/testing";
import { createTmux } from "../src/tmux";

setDefaultTimeout(60_000);

const socket = testTmuxSocket();
const tmux = createTmux({ socket, sessionName: "ccx" });
const root = realpathSync(tempDir("e2e-"));
const ccxHome = join(root, "ccx-home");
const daemonEnv = { ...process.env, CCX_HOME: ccxHome, CCX_PORT: "", CCX_CLAUDE_BIN: fakeClaudeBin() };
let daemon: Daemon | undefined;

afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function newRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), name);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

async function ccx(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const env = { HOME: process.env.HOME, CCX_HOME: ccxHome, CCX_DAEMON_URL: daemon?.url };
  const code = await runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, { env, cwd: root });
  return { code, out, err };
}

async function ccxJson<T>(...argv: string[]): Promise<T> {
  const r = await ccx(...argv, "--json");
  expect(r.err).toEqual([]);
  expect(r.code).toBe(0);
  return JSON.parse(r.out.at(-1) as string) as T;
}

async function hook(hookEvent: string, threadId: string, payload: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`${daemon?.url}/v1/hooks`, {
    method: "POST",
    headers: { authorization: `Bearer ${daemon?.config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ hookEvent, threadId, payload }),
  });
  expect(res.status).toBe(200);
}

const screen = async (id: string) => (await tmux.capture(id, { scrollback: 50 })).replace(/\n/g, "");

async function until(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

test("M2: create/list/fork/delete via the CLI, status in `ccx watch` < 1s, recovery after tmux kill-server", async () => {
  daemon = await startDaemon({ env: daemonEnv, port: 0, bind: { tailscale: false }, log: () => {} });
  expect(daemon.server.urls).toEqual([daemon.url]);
  const repoA = newRepo("alpha");
  const repoB = newRepo("beta");

  // 2 projects
  const pa = await ccxJson<Project>("project", "add", repoA);
  const pb = await ccxJson<Project>("project", "add", repoB, "--name", "Beta");
  expect([pa.name, pb.name]).toEqual(["alpha", "Beta"]);

  // 3 threads (one with an initial prompt)
  const t1 = (await ccxJson<{ thread: Thread }>("thread", "new", "alpha", "Auth flow", "--prompt", "add login")).thread;
  const t2 = (await ccxJson<{ thread: Thread }>("thread", "new", pa.id, "Cart fix")).thread;
  const t3 = (await ccxJson<{ thread: Thread }>("thread", "new", "Beta", "Docs")).thread;
  await until(async () => (await screen(t1.id)).includes("fake-claude args: add login"));

  // 1 fork (needs the parent's session, registered by the SessionStart hook)
  await hook("SessionStart", t1.id, { session_id: "sess-t1", source: "startup", cwd: t1.worktreePath });
  const fork = (await ccxJson<{ thread: Thread }>("thread", "fork", t1.id, "--name", "try redis")).thread;
  expect(fork).toMatchObject({ kind: "fork", parentThreadId: t1.id });
  await until(async () => (await screen(fork.id)).includes("--resume sess-t1 --fork-session"));

  const list = await ccx("thread", "list");
  expect(list.code).toBe(0);
  expect(list.out.join("\n")).toContain("↳");

  // Status change shows up in `ccx watch --json` within 1s.
  const watchOut: string[] = [];
  const stopWatch = new AbortController();
  const watching = runCli(
    ["watch", "--json"],
    { out: (l) => watchOut.push(l), err: () => {} },
    { env: { CCX_HOME: ccxHome, CCX_DAEMON_URL: daemon.url }, signal: stopWatch.signal },
  );
  await until(() => watchOut.some((l) => (JSON.parse(l) as { type: string }).type === "snapshot"));
  const sent = performance.now();
  await hook("UserPromptSubmit", t2.id);
  await until(() =>
    watchOut.some((l) => {
      const e = JSON.parse(l) as BusEvent;
      return e.type === "thread.status" && e.threadId === t2.id && e.payload.status === "working";
    }),
  );
  expect(performance.now() - sent).toBeLessThan(1000);
  await hook("Notification", t2.id);
  await until(() => watchOut.some((l) => l.includes('"status":"needs_input"')));
  stopWatch.abort();
  expect(await watching).toBe(0);

  // Delete (branch has no commits → merged → no force needed).
  const rm = await ccx("thread", "rm", t3.id);
  expect(rm.code).toBe(0);
  expect(await tmux.hasWindow(t3.id)).toBe(false);

  // Crash: tmux server dies, daemon restarts.
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  await daemon.stop();
  daemon = await startDaemon({ env: daemonEnv, port: 0, bind: { tailscale: false }, log: () => {} });
  expect(daemon.recovery.windowsRecreated.sort()).toEqual([t1.id, t2.id, fork.id].sort());

  const threads = await ccxJson<Thread[]>("thread", "list");
  expect(threads.map((t) => t.id).sort()).toEqual([t1.id, t2.id, fork.id].sort());
  expect(threads.find((t) => t.id === fork.id)?.parentThreadId).toBe(t1.id);
  expect(threads.find((t) => t.id === t1.id)?.activeSessionId).toBe("sess-t1");
  expect(threads.find((t) => t.id === t2.id)?.status).toBe("idle"); // was needs_input; claude died

  const windows = (await tmux.listWindows()).map((w) => w.name).sort();
  expect(windows).toEqual([t1.id, t2.id, fork.id].sort());
  for (const id of windows) {
    await until(async () => (await screen(id)).includes("is dormant"));
    expect(await screen(id)).not.toContain("fake-claude"); // claude was NOT launched
  }

  // Opening a thread resumes its latest session automatically.
  expect((await ccx("thread", "open", t1.id)).code).toBe(0);
  await until(async () => (await screen(t1.id)).includes("fake-claude args: --resume sess-t1"));
  expect(await screen(t2.id)).not.toContain("fake-claude");
});
