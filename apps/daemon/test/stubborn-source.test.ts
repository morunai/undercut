/** Bug 21: an agent that ignores being hung up on never works beside the one that takes over. Real daemon and tmux. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CreateThreadResponse, type HandoffPreview, HOOK_HEADERS, type Thread } from "@ccx/protocol";
import { type Daemon, startDaemon } from "../src/daemon";
import { isAlive } from "../src/system/ended";
import { fakeCodexBin, tempDir } from "../src/testing";
import { createTmux } from "../src/tmux";
import { killTestServer, privateSocket, waitUntil } from "../src/tmux/testkit";

setDefaultTimeout(30_000);

const socket = privateSocket("stubborn");
const tmux = createTmux({ socket, sessionName: "ccx" });
const root = realpathSync(tempDir("stubborn-"));
const folder = join(root, "work");
const projects = join(root, "projects");
let daemon: Daemon;

beforeAll(async () => {
  mkdirSync(folder);
  mkdirSync(join(projects, "work"), { recursive: true });
  const claude = join(root, "claude");
  writeFileSync(claude, "#!/bin/sh\ntrap '' HUP TERM INT\necho deaf\nwhile :; do sleep 0.2; done\n", { mode: 0o755 });
  daemon = await startDaemon({
    env: {
      ...process.env,
      CCX_HOME: join(root, "ccx"),
      CCX_PORT: "",
      CCX_TMUX_SOCKET: socket,
      CCX_CLAUDE_BIN: claude,
      CCX_CODEX_BIN: fakeCodexBin(),
      CCX_CLAUDE_PROJECTS_DIR: projects,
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

async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${daemon.url}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.config.token}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

test("it is killed first; only then the other one starts, with the text", async () => {
  const { thread } = await api<CreateThreadResponse>("POST", "/threads", { repoPath: folder });
  const { id } = thread;
  const session = "11111111-2222-4333-8444-555555555555";
  const transcript = join(projects, "work", `${session}.jsonl`);
  const line = { type: "user", uuid: "u1", parentUuid: null, sessionId: session, timestamp: new Date().toISOString() };
  writeFileSync(transcript, `${JSON.stringify({ ...line, message: { role: "user", content: "Build the shop" } })}\n`);
  const hook = { session_id: session, transcript_path: transcript, cwd: folder, source: "startup" };
  await api("POST", "/hooks/SessionStart", hook, { [HOOK_HEADERS.threadId]: id });
  await waitUntil(async () => (await tmux.capture(id)).includes("deaf"), 15_000);
  const pid = (await tmux.listWindows()).find((w) => w.name === id)?.panePid as number;

  const { digest } = await api<HandoffPreview>("GET", `/threads/${id}/handoff?to=codex`);
  const from = Date.now();
  const over = api<{ thread: Thread }>("POST", `/threads/${id}/handoff`, { to: "codex", digest });
  await Bun.sleep(1500);
  expect(isAlive(pid)).toBe(true);
  expect(await tmux.capture(id)).toContain("Handing over to Codex…");
  expect(daemon.threads.snapshot().threads[0]?.agent).toBeUndefined();
  expect((await over).thread.agent).toBe("codex");
  expect(Date.now() - from).toBeGreaterThan(4500);
  expect(isAlive(pid)).toBe(false);
  const now = () => daemon.store.getThread(id) as Thread;
  await waitUntil(() => now().handoff?.state === "done", 10_000);
  expect(now().title).toBe("New thread"); // not after the text
  await api("DELETE", `/threads/${id}`);
});
