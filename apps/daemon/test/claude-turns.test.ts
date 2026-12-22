/**
 * Turn status with the real Claude Code (opt-in: it needs the program, and what it draws and which hooks it runs change
 * between versions):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-turns.test.ts
 *
 * Nothing leaves the machine and nothing of the user's is read: the model is a local server, HOME and Claude Code's
 * config are temp folders, tmux has a socket of its own. The daemon is a process of its own, because tmux and so Claude
 * Code get its environment.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptRequest, ThreadStatus, TranscriptMessage } from "@ccx/protocol";
import type { BusEvent } from "../src/events";
import { tempDir, testTmuxSocket } from "../src/testing";
import { type FakeModel, startFakeModel } from "./fixtures/fake-model";

setDefaultTimeout(60_000);
const claude = process.env.CCX_TEST_CLAUDE;
const KEY = "sk-ant-test-000000000000";

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = server;
  await server.stop(true);
  return port as number;
}

describe.skipIf(!claude)("turn status with the real Claude Code", () => {
  const socket = `${testTmuxSocket()}-claude`;
  const root = claude ? realpathSync(tempDir("claude-")) : "";
  const repo = join(root, "repo");
  const config = join(root, ".claude");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    CCX_HOME: join(root, "ccx"),
    CCX_TMUX_SOCKET: socket,
    CCX_TAILSCALE: "off",
    CCX_CLAUDE_BIN: claude,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: KEY,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  let model: FakeModel;
  let daemon: ChildProcess | undefined;
  let url = "";
  let token = "";
  let stream: WebSocket | undefined;
  let projectId: string;
  const events: (BusEvent & { at: number })[] = [];

  beforeAll(async () => {
    model = startFakeModel();
    mkdirSync(repo);
    mkdirSync(join(config, "projects"), { recursive: true });
    const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args]);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(
      join(config, ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        hasSeenAutoDefaultNudge: true, // an offer that would cover the prompt
        theme: "dark",
        customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
        projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
      }),
    );
    writeFileSync(
      join(config, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "default", allow: ["Bash(sleep:*)"] } }),
    );
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    daemon = spawn(process.execPath, [join(import.meta.dir, "../src/cli/main.ts"), "daemon"], {
      env: { ...env, CCX_PORT: String(port), ANTHROPIC_BASE_URL: model.url },
      stdio: "ignore",
    });
    for (let i = 0; i < 100 && !(await up()); i++) await Bun.sleep(100);
    const headers = { authorization: `Bearer ${token}` };
    stream = new WebSocket(`${url.replace("http", "ws")}/v1/events`, { headers });
    stream.onmessage = (m) => events.push({ ...(JSON.parse(String(m.data)) as BusEvent), at: Date.now() });
    await until(() => events.length > 0, "the event stream");
    const created = await api("POST", "/v1/projects", { repoPath: repo });
    projectId = (created.project as { id: string } | undefined)?.id ?? (created.id as string);
  });

  afterAll(async () => {
    stream?.close();
    daemon?.kill("SIGTERM");
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    model?.stop();
  });

  /** The daemon answers and is done starting (503 until then). */
  async function up(): Promise<boolean> {
    try {
      token = readFileSync(join(env.CCX_HOME, "token"), "utf8").trim();
      return (await api("GET", "/v1/state")).httpStatus === 200;
    } catch {
      return false;
    }
  }

  async function api(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { httpStatus: res.status, ...((await res.json()) as object) };
  }

  async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
      await Bun.sleep(20);
    }
  }

  async function open() {
    const { thread } = (await api("POST", "/v1/threads", { projectId })) as {
      thread: { id: string; tmuxPaneId: string };
    };
    const { id, tmuxPaneId: pane } = thread;
    const tmux = (...args: string[]) => spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).stdout;
    const screen = () => tmux("capture-pane", "-p", "-t", pane);
    const key = (...keys: string[]) => tmux("send-keys", "-t", pane, ...keys);
    await until(() => /^❯/m.test(screen()), "Claude Code is ready").catch((err) => {
      throw new Error(`${err.message}\n${screen()}`);
    });
    await until(() => events.some((e) => e.type === "session.started" && e.threadId === id), "its session");
    await Bun.sleep(500); // it takes input a moment after it draws the box
    const statuses = (from = 0) =>
      events.flatMap((e) =>
        e.type === "thread.status" && e.threadId === id && e.at >= from ? [e.payload.status] : [],
      );
    const status = () => statuses().at(-1);
    const activity = () =>
      events
        .flatMap((e) => (e.type === "thread.activity" && e.threadId === id ? [e.payload.activity?.state] : []))
        .at(-1);
    return {
      id,
      key,
      screen,
      statuses,
      activity,
      is: (s: ThreadStatus, ms?: number) => until(() => status() === s, `${s}, is ${status()}`, ms),
      send: (text: string, extra: Partial<PromptRequest> = {}) =>
        api("POST", `/v1/threads/${id}/prompt`, { text, ...extra }),
      stop: () => api("POST", `/v1/threads/${id}/interrupt`),
      said: async () =>
        ((await api("GET", `/v1/threads/${id}/transcript`)).messages as TranscriptMessage[]).flatMap((m) =>
          m.kind === "user" ? [m.text] : [],
        ),
    };
  }
  const read = (text: string) => until(() => model.asked.some((a) => a.includes(text)), `${text} read`);

  test("Esc in the terminal, or Stop: idle within 2 s, during text, a tool and before any output", async () => {
    const t = await open();
    for (const what of ["do:slow", "do:sleep", "do:hang"]) {
      for (const stop of [() => t.key("Escape"), t.stop]) {
        await t.send(what);
        await t.is("working");
        await Bun.sleep(1200);
        await stop();
        await t.is("idle", 2000);
        await until(() => t.activity() !== "working", "no working line", 1500);
        await Bun.sleep(400);
        // Stopped before any output, Claude Code puts the prompt back; after Stop the box is free for the next one.
        if (stop !== t.stop) t.key("C-u");
      }
    }
    await t.stop();
    expect(t.statuses().at(-1)).toBe("idle");
  });

  test("a queued prompt: working through both replies, one message, also when it is read mid-turn", async () => {
    const t = await open();
    for (const first of ["do:slow", "do:sleep"]) {
      const from = Date.now();
      await t.send(first);
      await t.is("working");
      await Bun.sleep(1000);
      const text = `do:slow after ${first.slice(3)}`;
      expect((await t.send(text, { whileWorking: "queue" })).delivery).toBe("queued");
      await read(text);
      await Bun.sleep(2000);
      expect(t.statuses(from)).toEqual(["working"]);
      await t.is("idle");
      await Bun.sleep(800);
      expect(t.statuses(from)).toEqual(["working", "idle"]);
      expect((await t.said()).filter((m) => m.includes(text))).toEqual([text]);
    }
  });

  test("send now, and Stop with a queued prompt: Claude reads it at once and stays working", async () => {
    const t = await open();
    await t.send("do:slow");
    await t.is("working");
    await Bun.sleep(1000);
    expect((await t.send("do:slow now", { whileWorking: "interrupt" })).delivery).toBe("submitted");
    await read("do:slow now");
    await Bun.sleep(1000);
    await t.send("do:slow later", { whileWorking: "queue" });
    await t.stop();
    await read("do:slow later");
    await Bun.sleep(1500);
    expect(t.statuses().at(-1)).toBe("working");
    await t.is("idle");
  });

  test("a permission dialog: Stop and prompts are refused and it stays; Esc in the terminal ends the turn", async () => {
    const t = await open();
    await t.send("do:ask");
    await t.is("needs_input");
    await until(() => t.screen().includes("Do you want to proceed?"), "the dialog");
    expect((await t.stop()).httpStatus).toBe(409);
    expect((await t.send("x", { whileWorking: "interrupt" })).httpStatus).toBe(409);
    expect(t.screen()).toContain("Do you want to proceed?");
    t.key("Escape");
    await t.is("idle", 5000);
  });
});
