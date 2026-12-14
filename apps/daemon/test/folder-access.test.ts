/**
 * A daemon whose project lives in a macOS privacy folder (here `$HOME/Desktop` of the test's temp home) while the
 * TCC prompt is unanswered: start-up stays time-boxed, health reports `pending`, actions on that project fail
 * fast with 503, and once the prompt is answered everything works. The probe is a fake that blocks like the
 * prompt does; nothing here touches the real ~/Desktop.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FolderAccessResponse, HealthResponse } from "@ccx/protocol";
import type { FolderProbe, ProbeResult } from "../src/access";
import { type Daemon, startDaemon } from "../src/daemon";
import { fakeClaudeBin, tempDir, testTmuxSocket } from "../src/testing";

setDefaultTimeout(60_000);

const socket = `${testTmuxSocket()}-fa`;
const root = realpathSync(tempDir("fa-"));
const home = join(root, "home");
const desktop = join(home, "Desktop");
const repo = join(desktop, "app");
mkdirSync(repo, { recursive: true });
for (const args of [
  ["init", "-q", "-b", "main"],
  ["add", "."],
  ["commit", "-q", "-m", "i"],
]) {
  if (args[0] === "add") writeFileSync(join(repo, "f"), "x");
  spawnSync("git", ["-C", repo, ...args]);
}
const env = {
  ...process.env,
  HOME: home,
  CCX_HOME: join(root, "ccx-home"),
  CCX_PORT: "",
  CCX_TMUX_SOCKET: socket,
  CCX_CLAUDE_BIN: fakeClaudeBin(),
  CCX_CLAUDE_PROJECTS_DIR: join(root, "claude-projects"),
};
const base = { env, port: 0, bind: { tailscale: false }, log: () => {}, paneMonitorMs: 0, activityMs: 0 } as const;
let daemon: Daemon | undefined;

afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${daemon?.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon?.config.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

test("a project on the Desktop with the TCC prompt unanswered: nothing stalls; it works once allowed", async () => {
  // 1. Register the project while access is granted (e.g. an earlier run).
  daemon = await startDaemon({
    ...base,
    folderAccess: { enabled: true, home, probe: () => ({ result: Promise.resolve("ok"), cancel: () => {} }) },
  });
  const created = await api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: repo });
  expect(created.status).toBe(201);
  const projectId = created.body.project.id;
  expect((await api<HealthResponse>("GET", "/v1/health")).body.folderAccess).toEqual([
    expect.objectContaining({ path: desktop, kind: "desktop", status: "ok", projects: 1 }),
  ]);
  await daemon.stop();

  // 2. Restart where the prompt is up (an upgrade changed the binary's identity): the probe blocks.
  const probed: string[] = [];
  let answer: ((r: ProbeResult) => void) | undefined;
  const blocked: FolderProbe = (folder) => {
    probed.push(folder);
    return { result: new Promise<ProbeResult>((resolve) => (answer = resolve)), cancel: () => {} };
  };
  const t0 = Date.now();
  daemon = await startDaemon({
    ...base,
    folderAccess: { enabled: true, home, probe: blocked, startupWaitMs: 200, waitMs: 100 },
  });
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(probed).toEqual([desktop]); // only the folder that holds a project; never Documents/Downloads
  const health = await api<HealthResponse>("GET", "/v1/health");
  expect(health.body.capabilities).toContain("folderAccess");
  expect(health.body.folderAccess).toEqual([expect.objectContaining({ path: desktop, status: "pending" })]);

  // A user action on that project answers 503 quickly with what to do; other requests are served meanwhile.
  const t1 = Date.now();
  const refused = await api<{ error: { code: string; message: string } }>("POST", "/v1/threads", {
    projectId,
    title: "t",
  });
  expect(refused.status).toBe(503);
  expect(refused.body.error.message).toContain("Desktop folder");
  expect(Date.now() - t1).toBeLessThan(3000);
  expect((await api("GET", "/v1/state")).status).toBe(200);
  expect(probed).toEqual([desktop]); // the probe in flight is reused, no second prompt

  // 3. The user clicks Allow.
  answer?.("ok");
  const after = await api<FolderAccessResponse>("POST", "/v1/folder-access");
  expect(after.body.folderAccess).toEqual([expect.objectContaining({ path: desktop, status: "ok" })]);
  const ok = await api<{ thread: { id: string } }>("POST", "/v1/threads", { projectId, title: "t", kind: "terminal" });
  expect(ok.status).toBe(201);
});
