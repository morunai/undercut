/** A thread of Codex from its creation to its end: a real daemon and tmux, the stand-in for codex. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CreateThreadResponse, ListAgentsResponse, StateSnapshot, Thread, TranscriptPage } from "@ccx/protocol";
import { codexRunDir, codexSocket } from "../src/codex/launch";
import { type Daemon, startDaemon } from "../src/daemon";
import { fakeCodexBin, tempDir } from "../src/testing";
import { createTmux } from "../src/tmux";
import { killTestServer, privateSocket, waitUntil } from "../src/tmux/testkit";

setDefaultTimeout(30_000);

const socket = privateSocket("codex");
const tmux = createTmux({ socket, sessionName: "ccx" });
const root = realpathSync(tempDir("codex-"));
const ccxHome = join(root, "ccx");
const folder = join(root, "work");
/** What CCX_CODEX_BIN is: a script whose content decides what is installed. */
const codex = join(root, "codex");
const install = (script: string) => writeFileSync(codex, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
let daemon: Daemon;

beforeAll(async () => {
  mkdirSync(folder);
  mkdirSync(join(root, "projects"));
  install("echo codex-cli 0.150.0");
  daemon = await startDaemon({
    env: {
      ...process.env,
      CCX_HOME: ccxHome,
      CCX_PORT: "",
      CCX_TMUX_SOCKET: socket,
      CCX_CODEX_BIN: codex,
      CCX_CLAUDE_PROJECTS_DIR: join(root, "projects"),
    },
    port: 0,
    bind: { tailscale: false },
    log: () => {},
    paneMonitorMs: 100,
    codexLinksMs: 100,
  });
});
afterAll(async () => {
  await daemon?.stop();
  killTestServer(socket);
});

async function api<T>(method: string, path: string, body?: unknown): Promise<T & { httpStatus: number }> {
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.config.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { httpStatus: res.status, ...((await res.json()) as T) };
}
const create = (body: object) =>
  api<CreateThreadResponse & { error?: { message: string } }>("POST", "/v1/threads", { repoPath: folder, ...body });
/** Without spaces: one at the end of a row is lost, and where rows end depends on how long the folder's name is. */
const unspaced = (text: string) => text.replace(/\s/g, "");
const screen = async (id: string) => unspaced(await tmux.capture(id, { scrollback: 50 }));
const serverPid = (id: string) => Number(readFileSync(`${codexSocket(ccxHome, id)}.pid`, "utf8"));
const alive = (pid: number) => spawnSync("kill", ["-0", String(pid)]).status === 0;

test("refused before anything is made: too old, unknown, or as a terminal", async () => {
  const old = await create({ agent: "codex" });
  expect(old.httpStatus).toBe(409);
  expect(JSON.stringify(old)).toContain("Update Codex: 0.150.0 is installed");
  expect((await create({ agent: "gemini" })).httpStatus).toBe(400);
  expect((await create({ agent: "codex", kind: "terminal" })).httpStatus).toBe(400);
  const state = await api<StateSnapshot>("GET", "/v1/state");
  expect(state.threads).toEqual([]);
  expect(state.availableAgents?.map((a) => [a.id, a.ready])).toContainEqual(["codex", false]);
});

test("a Codex thread opens in its folder with its prompt, is Codex's in the state, and leaves nothing when deleted", async () => {
  // Installed since the last look: nobody has to restart anything.
  install(`exec "${fakeCodexBin()}" "$@"`);
  const made = await create({ agent: "codex", prompt: "fix the login" });
  expect(made.httpStatus).toBe(201);
  const { thread } = made;
  expect(thread.agent).toBe("codex");
  await waitUntil(async () => (await screen(thread.id)).includes(unspaced("fake-codex thread")), 10_000);
  const shown = await screen(thread.id);
  expect(shown).toContain(unspaced(`"-C","${folder}","--","fix the login"]`));
  expect(shown).toContain(unspaced(`fake-codex thread: ${thread.id} cwd: ${folder}`));
  const agents = await api<ListAgentsResponse>("GET", "/v1/agents");
  expect(agents.agents.find((a) => a.id === "codex")).toMatchObject({ ready: true, version: "0.177.4" });

  const pid = serverPid(thread.id);
  expect(alive(pid)).toBe(true);
  // Several looks later it still runs.
  await Bun.sleep(400);
  expect(alive(pid)).toBe(true);
  expect((await api("DELETE", `/v1/threads/${thread.id}`)).httpStatus).toBe(200);
  expect(alive(pid)).toBe(false);
  expect(readdirSync(codexRunDir(ccxHome))).toEqual([]);
});

test("its terminal ends: the server goes too, and opening the thread starts both again", async () => {
  const { thread } = await create({ agent: "codex" });
  await waitUntil(async () => (await screen(thread.id)).includes(unspaced("fake-codex thread")), 10_000);
  const pid = serverPid(thread.id);
  await tmux.sendKeys(thread.id, ["C-d"]);
  await waitUntil(() => !alive(pid));
  const now = async () =>
    (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === thread.id) as Thread;
  await waitUntil(async () => (await now()).status === "exited");
  expect((await api("POST", `/v1/threads/${thread.id}/open`)).httpStatus).toBe(200);
  await waitUntil(async () => (await screen(thread.id)).includes(unspaced("fake-codex thread")), 10_000);
  expect(serverPid(thread.id)).not.toBe(pid);
  expect((await now()).agent).toBe("codex");
  await api("DELETE", `/v1/threads/${thread.id}`);
});

test("its chat, prompts and Stop over the API, and what an installed app offers that only Claude has", async () => {
  const { thread } = await create({ agent: "codex", prompt: "fix the login" });
  const path = `/v1/threads/${thread.id}`;
  const now = async () =>
    (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === thread.id) as Thread;
  const chat = async () =>
    (await api<TranscriptPage>("GET", `${path}/transcript`)).messages.map((m) => ("text" in m ? m.text : m.kind));
  await waitUntil(async () => (await chat()).at(-1) === "Echo: fix the login", 10_000);
  await waitUntil(async () => (await now()).resumable);
  expect(await now()).toMatchObject({ status: "idle", title: "fix the login" });
  expect((await now()).unread?.text).toBe("Echo: fix the login");

  expect(await api("POST", `${path}/prompt`, { text: "slow one" })).toMatchObject({ delivery: "submitted" });
  await waitUntil(async () => (await now()).status === "working");
  expect((await api("POST", `${path}/prompt`, { text: "two" })).httpStatus).toBe(409);
  const queued = await api("POST", `${path}/prompt`, { text: "two", whileWorking: "queue" });
  expect(queued).toMatchObject({ delivery: "queued" });
  expect((await api("POST", `${path}/interrupt`)).httpStatus).toBe(200);
  await waitUntil(async () => (await now()).status === "idle");
  await waitUntil(async () => (await chat()).at(-1) === "[Request interrupted by user]");
  expect((await chat()).slice(2, 4)).toEqual(["slow one", "two"]);
  // Typed there: only a command, and text that is not to be sent.
  const typed = await api("POST", `${path}/prompt`, { text: "/compact", asCommand: true });
  expect({ typed, screen: await screen(thread.id) }).toMatchObject({ typed: { delivery: "submitted" } });
  await waitUntil(async () => (await screen(thread.id)).includes(unspaced("fake-codex got: /compact"))).catch(() => {});
  expect(await screen(thread.id)).toContain(unspaced("fake-codex got: /compact"));

  await expect(daemon.threads.chooseModel(thread.id, {})).rejects.toThrow("choose the model in its terminal");
  const refused = await api<{ error: { message: string } }>("POST", `${path}/trust`);
  expect(refused.httpStatus).toBe(409);
  expect(refused.error.message).toStartWith("This is a Codex thread:");

  const source = (await now()).activeSessionId as string;
  const fork = await api<{ thread: Thread }>("POST", `${path}/fork`, { prompt: "the other way" });
  expect(fork).toMatchObject({
    httpStatus: 201,
    thread: { agent: "codex", kind: "fork", forkedFromSessionId: source },
  });
  // Its id is Codex's to choose.
  expect(fork.thread.pendingSessionId).toBeUndefined();
  await waitUntil(
    async () => (await screen(fork.thread.id)).includes(unspaced(`"fork","${source}","--","the other way"]`)),
    10_000,
  );
  await api("DELETE", `/v1/threads/${fork.thread.id}`);
  const session = join(ccxHome, "codex/history", (await now()).activeSessionId as string);
  expect(existsSync(session)).toBe(true);
  await api("DELETE", path);
  expect(existsSync(session)).toBe(false);
});

test("without `agent`, and with `claude`, a thread is Claude's as ever", async () => {
  for (const body of [{}, { agent: "claude" }]) {
    const { thread } = await create(body);
    expect(thread.agent).toBeUndefined();
    await waitUntil(async () => (await screen(thread.id)).includes(unspaced("fake-claude args")));
    await api("DELETE", `/v1/threads/${thread.id}`);
  }
});
