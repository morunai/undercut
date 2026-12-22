import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "../testing";
import { CliTmux } from "../tmux/adapter";
import { exec } from "../tmux/exec";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { FullDiskAccess, takeHelper } from "./helper";

describe("FullDiskAccess", () => {
  test("asks the helper about the tmux server and keeps the answer for a moment", async () => {
    let now = 0;
    let answer = { code: 0, stdout: '{"fullDiskAccess":"denied","held":false}', stderr: "" };
    let pid: number | undefined = 42;
    const asked: string[] = [];
    const access = new FullDiskAccess({
      helper: "/h",
      serverPid: async () => pid,
      exec: async (argv) => {
        asked.push(argv.join(" "));
        return answer;
      },
      now: () => now,
    });
    expect(access.current()).toBeUndefined();
    await access.refresh();
    expect(asked).toEqual(["/h check 42"]);
    expect(access.current()).toEqual({ status: "denied", sessions: false, helper: "/h" });
    expect(asked).toHaveLength(1);

    now = 2000;
    pid = undefined;
    answer = { ...answer, stdout: '{"fullDiskAccess":"granted","held":false}' };
    await access.refresh();
    expect(access.current()).toEqual({ status: "granted", sessions: true, helper: "/h" });

    answer = { ...answer, stdout: '{"fullDiskAccess":"unknown","held":false}' };
    await access.refresh();
    expect(access.current()?.status).toBe("granted");
  });

  test("the helper's variables stay out of what the daemon starts", () => {
    const env: Record<string, string | undefined> = { CCX_HELPER: "/h", PATH: "/bin" };
    expect(takeHelper(env, () => {})).toBe("/h");
    expect(env).toEqual({ PATH: "/bin" });
    expect(takeHelper(env, () => {})).toBeUndefined();
  });
});

describe.if(process.platform === "darwin")("ccx-helper", () => {
  const dir = tempDir("helper-bin-");
  const helper = join(dir, "ccx-helper");
  const socket = privateSocket("helper");
  const source = resolve(import.meta.dir, "../../../macos/Helper/main.c");
  const gone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };

  beforeAll(async () => {
    expect(await exec(["cc", "-o", helper, source])).toMatchObject({ code: 0 });
  });
  afterAll(() => killTestServer(socket));

  test("run passes on signals and the exit code, and its end is noticed by the daemon", async () => {
    expect((await exec([helper, "run", "/bin/sh", "-c", "exit 3"])).code).toBe(3);
    const script = join(dir, "daemon.ts");
    writeFileSync(
      script,
      `import { takeHelper } from ${JSON.stringify(join(import.meta.dir, "helper.ts"))};
process.on("SIGTERM", () => process.exit(7));
takeHelper(process.env, () => process.exit(0));
console.log(process.pid);
setInterval(() => {}, 1000);`,
    );
    const start = async () => {
      const p = Bun.spawn([helper, "run", process.execPath, script], { stdout: "pipe", stderr: "inherit" });
      const { value } = await p.stdout.getReader().read();
      return { p, daemon: Number(new TextDecoder().decode(value)) };
    };
    const asked = await start();
    asked.p.kill("SIGTERM");
    expect(await asked.p.exited).toBe(7);
    const killed = await start();
    expect(gone(killed.daemon)).toBe(false);
    killed.p.kill("SIGKILL");
    await waitUntil(() => gone(killed.daemon));
  });

  test("a tmux server started through hold belongs to a helper that ends with it", async () => {
    const tmux = new CliTmux({ sessionName: "ccx", socket, helper });
    await tmux.ensureSession();
    const pid = (await tmux.serverPid()) as number;
    const readable = join(dir, "readable");
    const secret = join(dir, "secret");
    writeFileSync(readable, "");
    writeFileSync(secret, "");
    chmodSync(secret, 0o000);
    const check = async (server: number, file: string) =>
      JSON.parse((await exec([helper, "check", String(server), file], { cwd: dir })).stdout);
    expect(await check(pid, readable)).toEqual({ fullDiskAccess: "granted", held: true });
    // Not one the helper started. (Every command here runs in the temp folder: this repo may be on the Desktop.)
    expect(await check(process.pid, secret)).toEqual({ fullDiskAccess: "denied", held: false });
    // A second new-session joins the running server.
    await tmux.ensureSession();
    expect(await tmux.serverPid()).toBe(pid);

    const holders = async () => (await exec(["pgrep", "-f", `serve .*${socket}`])).stdout.trim();
    expect(await holders()).not.toBe("");
    tmuxRaw(socket, "kill-server");
    await waitUntil(async () => (await holders()) === "");
  });

  test("a helper that cannot start the server is done without", async () => {
    const broken = join(dir, "broken");
    writeFileSync(broken, "#!/bin/sh\nexit 125\n", { mode: 0o755 });
    for (const bad of [broken, join(dir, "missing")]) {
      const tmux = new CliTmux({ sessionName: "ccx", socket, helper: bad });
      await tmux.ensureSession();
      expect(await tmux.serverRunning()).toBe(true);
      killTestServer(socket);
      await waitUntil(async () => !(await tmux.serverRunning()));
    }
  });
});
