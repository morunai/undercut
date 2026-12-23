import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "../daemon";
import { tempDir, testTmuxSocket } from "../testing";
import { runCli } from "./run";

const socket = testTmuxSocket();
let daemon: Daemon | undefined;
afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

test("`ccx token rotate` (C24): old token 401, new token works, open event streams close with 4401 (C13)", async () => {
  const home = join(tempDir("rotate-"), "ccx");
  const env = { ...process.env, CCX_HOME: home, CCX_PORT: "", CCX_TMUX_SOCKET: socket };
  daemon = await startDaemon({ env, port: 0, bind: { tailscale: false }, log: () => {}, paneMonitorMs: 0 });
  const d = daemon;
  const old = d.config.token;
  expect(old).toMatch(/^ccx_/);

  const ws = new WebSocket(`${d.url.replace("http", "ws")}/v1/events`, {
    headers: { authorization: `Bearer ${old}` },
  } as unknown as string[]);
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true })); // snapshot

  const out: string[] = [];
  const signalled: Array<[number, string]> = [];
  const code = await runCli(
    ["token", "rotate"],
    { out: (l) => out.push(l), err: (l) => out.push(l) },
    {
      env: { CCX_HOME: home, CCX_DAEMON_URL: d.url },
      cwd: "/",
      // Stands in for SIGHUP → cli/daemon.ts → reloadToken (never signal the test runner itself).
      kill: (pid, sig) => {
        signalled.push([pid, sig]);
        d.reloadToken();
      },
    },
  );
  expect(code).toBe(0);
  expect(signalled).toEqual([[process.pid, "SIGHUP"]]);
  const fresh = readFileSync(join(home, "token"), "utf8").trim();
  expect(fresh).not.toBe(old);
  expect(out.join("\n")).not.toContain(fresh);
  expect(out.join("\n")).not.toContain("re-pair");
  expect(out.join("\n")).toContain("paired devices carry on");
  expect(await closed).toBe(4401);
  const get = (token: string) => fetch(`${d.url}/v1/state`, { headers: { authorization: `Bearer ${token}` } });
  expect((await get(old)).status).toBe(401);
  expect((await get(fresh)).status).toBe(200);
  expect(d.reloadToken()).toBe(false);
  const audit = readFileSync(join(home, "audit.jsonl"), "utf8");
  expect(audit).toContain('"token.rotated"');
  expect(audit).not.toContain(fresh);
});

test("`ccx token` prints the token itself (what the iPhone asks for); --path prints the file", async () => {
  const home = join(tempDir("token-print-"), "ccx");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const token = `ccx_${"a".repeat(43)}`;
  writeFileSync(join(home, "token"), `${token}\n`, { mode: 0o600 });
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      argv,
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      { env: { CCX_HOME: home }, cwd: "/" },
    );
    return { code, out, err };
  };
  expect(await run(["token"])).toEqual({ code: 0, out: [token], err: [] });
  expect((await run(["token", "--show"])).out).toEqual([token]);
  expect(await run(["token", "--path"])).toEqual({ code: 0, out: [join(home, "token")], err: [] });

  const missing = join(tempDir("token-missing-"), "ccx");
  const out: string[] = [];
  const code = await runCli(
    ["token"],
    { out: (l) => out.push(l), err: (l) => out.push(l) },
    { env: { CCX_HOME: missing }, cwd: "/" },
  );
  expect(code).not.toBe(0);
  expect(out.join("\n")).toContain("start the daemon");
});
