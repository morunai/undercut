/** What is left of a Codex whose window is gone ends; nothing else does. Stand-in only, real processes. */
import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeCodexBin, tempDir } from "../testing";
import { waitUntil } from "../tmux/testkit";
import { codexRunDir, codexSocket } from "./launch";
import type { CodexLink } from "./link";
import { CodexLinks, type CodexServer } from "./links";
import { CodexRpc } from "./rpc";

const started: ChildProcess[] = [];
afterAll(() => {
  for (const p of started) p.kill("SIGKILL");
});

function setup() {
  const ccxHome = tempDir("codex-links-");
  mkdirSync(codexRunDir(ccxHome), { recursive: true });
  return { ccxHome, links: new CodexLinks({ ccxHome, intervalMs: 0 }) };
}

const gone = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;

/**
 * A server as a window's script starts it, in the group of the window's process, which `closeWindow` ends.
 */
async function server(
  ccxHome: string,
  id: string,
  env: Record<string, string> = {},
  listen = codexSocket(ccxHome, id),
  bin = fakeCodexBin(),
) {
  const socket = codexSocket(ccxHome, id);
  const script = `"$1" app-server --listen "unix://$2" </dev/null & echo $! > "$3.pid"; exec sleep 60`;
  const window = spawn("/bin/sh", ["-c", script, "window", bin, listen, socket], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  started.push(window);
  await waitUntil(() => existsSync(listen));
  const pid = Number(await Bun.file(`${socket}.pid`).text());
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const closeWindow = async () => {
    window.kill("SIGKILL");
    await waitUntil(() => gone(window));
  };
  return { socket, pid, alive, closeWindow, kill: () => alive() && process.kill(pid, "SIGKILL") };
}

describe("the end of a Codex", () => {
  test("deleted: gone within three seconds, also one that ignores being told; no file is left", async () => {
    const { ccxHome, links } = setup();
    const kinds: Record<string, string>[] = [{}, { FAKE_CODEX_BUSY: "1" }, { FAKE_CODEX_STUBBORN: "1" }];
    for (const env of kinds) {
      const s = await server(ccxHome, "thr_a", env);
      await s.closeWindow();
      const from = Date.now();
      await links.end("thr_a");
      expect(s.alive()).toBe(false);
      expect(Date.now() - from).toBeLessThan(3000);
      expect(readdirSync(codexRunDir(ccxHome))).toEqual([]);
    }
  });

  test("the command it was running goes with it", async () => {
    const { ccxHome, links } = setup();
    const command = `sleep 5${process.pid}.5`;
    const running = () => spawnSync("pgrep", ["-fx", command], { encoding: "utf8" }).stdout.trim() !== "";
    const s = await server(ccxHome, "thr_run", { FAKE_CODEX_BUSY: "1", FAKE_CODEX_COMMAND: command });
    await waitUntil(running);
    await s.closeWindow();
    await links.sweep();
    expect(s.alive()).toBe(false);
    expect(running()).toBe(false);
  });

  test("bug 8: a window that closed without the daemon: the next look ends its server, not one with a window", async () => {
    const { ccxHome, links } = setup();
    const left = await server(ccxHome, "thr_left", { FAKE_CODEX_BUSY: "1" });
    const open = await server(ccxHome, "thr_open");
    await links.sweep();
    expect([left.alive(), open.alive()]).toEqual([true, true]);
    await left.closeWindow();
    await links.sweep();
    expect([left.alive(), open.alive()]).toEqual([false, true]);
    expect(existsSync(`${left.socket}.pid`)).toBe(false);
    expect(existsSync(`${open.socket}.pid`)).toBe(true);
    open.kill();
  });

  test("bug 9: the pid belongs to another Codex by now: never signalled, by a look or a delete", async () => {
    const { ccxHome, links } = setup();
    // The user's own: the same program and command, on a socket that is not this thread's.
    const other = await server(
      ccxHome,
      "thr_b",
      {},
      codexSocket(tempDir("own-codex-"), "own").replace("/codex/run", ""),
    );
    await other.closeWindow();
    await links.sweep();
    expect(other.alive()).toBe(true);
    expect(existsSync(`${other.socket}.pid`)).toBe(false);
    writeFileSync(`${other.socket}.pid`, `${other.pid}\n`);
    await links.end("thr_b");
    expect(other.alive()).toBe(true);
    other.kill();
  });

  test("a window that is started again: prompts wait for its new server, though the old one is still ending", async () => {
    const { ccxHome } = setup();
    const link = () => ({ start: () => {}, close: () => {}, ready: async () => {} }) as unknown as CodexLink;
    const links = new CodexLinks({ ccxHome, intervalMs: 0, link });
    const old = await server(ccxHome, "thr_a");
    await links.sweep();
    await links.ready("thr_a");
    links.launching("thr_a", false);
    let ready = false;
    const waiting = links.ready("thr_a").then(() => {
      ready = true;
    });
    await Bun.sleep(200);
    expect(ready).toBe(false);
    old.kill();
    await old.closeWindow();
    rmSync(old.socket, { force: true });
    await server(ccxHome, "thr_a");
    await waiting;
    await links.end("thr_a");
  });

  test("a codex that is a script of its package manager: its terminal is seen on the socket of what it started", async () => {
    const { ccxHome } = setup();
    let terminal: () => Promise<boolean> = async () => false;
    const link = (s: CodexServer) => {
      terminal = s.terminal;
      return { start: () => {}, close: () => {} } as unknown as CodexLink;
    };
    const links = new CodexLinks({ ccxHome, intervalMs: 0, link });
    const script = join(tempDir("npm-codex-"), "codex");
    writeFileSync(script, `#!/bin/sh\n"${fakeCodexBin()}" "$@"\nexit $?\n`, { mode: 0o755 });
    const s = await server(ccxHome, "thr_npm", {}, undefined, script);
    await links.sweep();
    // Only macOS tells who is connected to a socket; elsewhere the terminal is taken to be there.
    expect(await terminal()).toBe(process.platform !== "darwin");
    const client = await CodexRpc.connect(s.socket, { message: () => {}, close: () => {} });
    expect(await terminal()).toBe(true);
    client.close();
    await s.closeWindow();
    expect(await links.end("thr_npm")).toBe(true);
    expect(s.alive()).toBe(false);
  });

  test("a server that died while the daemon was away: its thread is told, if the terminal is still there", async () => {
    const { ccxHome } = setup();
    const told: string[] = [];
    const link = (s: CodexServer) =>
      ({
        start: () => {},
        close: () => {},
        serverGone: () => s.open() && told.push(s.threadId),
      }) as unknown as CodexLink;
    const links = new CodexLinks({ ccxHome, intervalMs: 0, link });
    for (const id of ["thr_open", "thr_closed"]) {
      writeFileSync(`${codexSocket(ccxHome, id)}.pid`, `${spawnSync("/usr/bin/true").pid}\n`);
    }
    const words = ["--remote", `unix://${codexSocket(ccxHome, "thr_open")}`];
    const terminal = spawn("/bin/sh", ["-c", "sleep 60; :", "codex", ...words], { detached: true, stdio: "ignore" });
    started.push(terminal);
    await links.sweep();
    expect(told).toEqual(["thr_open"]);
    await links.sweep();
    expect(told).toHaveLength(1);
    expect(readdirSync(codexRunDir(ccxHome))).toEqual([]);
    // The daemon ends before the link has told it: the store is closed by then.
    let open: () => boolean = () => false;
    const late = new CodexLinks({
      ccxHome,
      intervalMs: 0,
      link: (s) => {
        open = s.open;
        return link(s);
      },
    });
    writeFileSync(`${codexSocket(ccxHome, "thr_open")}.pid`, `${spawnSync("/usr/bin/true").pid}\n`);
    await late.sweep();
    expect(open()).toBe(true);
    await late.stop();
    expect(open()).toBe(false);
    process.kill(-(terminal.pid as number), "SIGKILL");
  });

  test("looked at before its script has become Codex: found all the same, a moment later", async () => {
    const { ccxHome } = setup();
    const followed: string[] = [];
    const link = (s: { threadId: string }) => {
      followed.push(s.threadId);
      return { start: () => {}, close: () => {} } as unknown as CodexLink;
    };
    const links = new CodexLinks({ ccxHome, intervalMs: 0, link });
    const socket = codexSocket(ccxHome, "thr_a");
    const script = `(sleep 0.3; exec "$1" app-server --listen "unix://$2") </dev/null & echo $! > "$2.pid"; exec sleep 60`;
    const window = spawn("/bin/sh", ["-c", script, "window", fakeCodexBin(), socket], {
      detached: true,
      stdio: "ignore",
    });
    started.push(window);
    await waitUntil(() => existsSync(`${socket}.pid`));
    await links.sweep();
    expect(followed).toEqual([]);
    await waitUntil(() => existsSync(socket));
    await links.sweep();
    expect(followed).toEqual(["thr_a"]);
    await links.end("thr_a");
  });

  test("nothing there, or nonsense: no error", async () => {
    const links = new CodexLinks({ ccxHome: tempDir("codex-none-") });
    await links.sweep();
    await links.end("thr_none");
    const { ccxHome, links: more } = setup();
    writeFileSync(`${codexSocket(ccxHome, "thr_c")}.pid`, "-1\n");
    await more.sweep();
    await more.end("thr_c");
    expect(readdirSync(codexRunDir(ccxHome))).toEqual([]);
  });
});
