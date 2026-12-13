/**
 * `ccx attach` / `ccx ssh-attach` against a real tmux server on a private socket (`ccx-test-<pid>-att`).
 * The attach client runs in a Bun PTY instead of the test runner's terminal; never the default server.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { StateSnapshot, Thread } from "@ccx/protocol";
import { tempDir } from "../testing";
import { type CliTmuxServer, createTmuxServer } from "../tmux/server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { type AttachDeps, type AttachProcess, attachCommand, SSH_ORIGINAL_COMMAND, sshAttachCommand } from "./attach";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";

setDefaultTimeout(30_000);

const socket = privateSocket("att");
const THREAD = "thr_01hzzzzzzzzzzzzzzzzzzzzzzz";
let tmux: CliTmuxServer;
let cwd: string;

function ctx(opts: { opened?: string[]; shells?: string[]; daemonDown?: boolean; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const state = {
    threads: [{ id: THREAD, title: "Auth flow", tmuxWindow: THREAD } as Thread],
    projects: [],
  } as unknown as StateSnapshot;
  const client = {
    async state() {
      if (opts.daemonDown) throw new Error("connection refused");
      return state;
    },
    async open(id: string) {
      if (opts.daemonDown) throw new Error("connection refused");
      opts.opened?.push(id);
      return { ok: true };
    },
    async laneShell(id: string) {
      opts.shells?.push(id);
      await tmux.newWindow(id, cwd, {}, ["sleep", "600"], { kind: "lane" }).catch(() => undefined);
      return { ok: true, laneId: id, tmuxWindow: id, created: true };
    },
  };
  const c = {
    env: { CCX_TMUX_SOCKET: socket, ...opts.env },
    cwd,
    fetch: fetch,
    ws: () => {
      throw new Error("unused");
    },
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    client: () => client,
  } as unknown as CliContext;
  return { c, out, err };
}

/** Attach client in a PTY that detaches (prefix + d) once tmux shows destroy-unattached on its view. */
function ptySpawn(seen: { view?: string; du?: string; window?: string }): AttachDeps["spawn"] {
  return (argv, env): AttachProcess => {
    const view = (argv.at(-1) as string).slice(1); // "=ccx-view-…"
    seen.view = view;
    const proc = Bun.spawn([...argv], { env, terminal: { cols: 80, rows: 24, data() {} } });
    void (async () => {
      await waitUntil(() => tmuxRaw(socket, "show-options", "-v", "-t", `=${view}:`, "destroy-unattached") === "on");
      seen.du = "on";
      seen.window = tmuxRaw(socket, "display-message", "-p", "-t", `=${view}:`, "#{window_name}");
      proc.terminal?.write("\x02d");
    })();
    return proc;
  };
}

beforeAll(async () => {
  cwd = tempDir("att-");
  tmux = createTmuxServer({ socket, sessionName: "ccx" });
  await tmux.configureServer({ paneDiedCommand: "" });
  await tmux.newLazyWindow({
    name: THREAD,
    cwd,
    launch: { cwd, env: {}, cmd: ["/bin/sh", "-c", "echo attached-claude; exec sleep 600"] },
  });
});

afterAll(() => killTestServer(socket));

describe("ccx attach", () => {
  test("grouped view on the thread's window, destroy-unattached after attach, view gone after detach", async () => {
    const opened: string[] = [];
    const { c } = ctx({ opened });
    const seen: { view?: string; du?: string; window?: string } = {};
    const code = await attachCommand(c, ["Auth flow"], { tmux, isTty: true, spawn: ptySpawn(seen) });
    expect(code).toBe(0);
    expect(opened).toEqual([THREAD]);
    expect(seen.view).toMatch(/^ccx-view-cli-[0-9a-f]{12}$/);
    expect(seen.du).toBe("on");
    expect(seen.window).toBe(THREAD);
    expect(await tmux.listViews()).toEqual([]);
    // The attach released the lazy placeholder (hook), once.
    await waitUntil(async () =>
      (await tmux.capturePane((await tmux.paneRef(THREAD))?.paneId as string)).includes("attached-claude"),
    );
    expect(await tmux.isLazy(THREAD)).toBe(false);
  });

  test("a lane id attaches to the lane's shell window, made by the daemon on demand (ADR 0003)", async () => {
    const lane = "lane_0123456789abcdef";
    const opened: string[] = [];
    const shells: string[] = [];
    const { c } = ctx({ opened, shells });
    const seen: { view?: string; window?: string } = {};
    expect(await attachCommand(c, [lane], { tmux, isTty: true, spawn: ptySpawn(seen) })).toBe(0);
    expect(shells).toEqual([lane]);
    expect(opened).toEqual([]);
    expect(seen.window).toBe(lane);
    expect(await tmux.listViews()).toEqual([]); // the view went with the detach
    await tmux.killWindow(lane);
  });

  test("works without the daemon for a full thread id (default socket from CCX_TMUX_SOCKET)", async () => {
    const { c, err } = ctx({ daemonDown: true });
    const seen: { view?: string } = {};
    expect(await attachCommand(c, [THREAD], { isTty: true, spawn: ptySpawn(seen) })).toBe(0);
    expect(err.join("\n")).toContain("daemon not reachable");
    expect(await tmux.listViews()).toEqual([]);
  });

  test("errors: no terminal, unknown window, usage", async () => {
    const { c } = ctx();
    await expect(attachCommand(c, [THREAD], { tmux, isTty: false })).rejects.toBeInstanceOf(CliError);
    await expect(
      attachCommand(c, ["thr_01hyyyyyyyyyyyyyyyyyyyyyyy", "--no-open"], { tmux, isTty: true, spawn: ptySpawn({}) }),
    ).rejects.toThrow(/no tmux window/);
    await expect(attachCommand(c, [], { tmux, isTty: true })).rejects.toMatchObject({ exitCode: EXIT.usage });
    const { c: h, out } = ctx();
    expect(await attachCommand(h, ["--help"])).toBe(0);
    expect(out.join("\n")).toContain("usage: ccx attach");
  });
});

describe("ccx ssh-attach (S11, 0002 D19)", () => {
  test("only `attach <id>` is accepted", async () => {
    for (const bad of [
      "",
      "attach",
      "attach a b",
      "attach x;rm -rf ~",
      "bash",
      "attach $(id)",
      `attach ${"a".repeat(65)}`,
    ]) {
      expect(SSH_ORIGINAL_COMMAND.test(bad)).toBe(false);
      const { c } = ctx({ env: { SSH_ORIGINAL_COMMAND: bad } });
      await expect(sshAttachCommand(c, [], { tmux, isTty: true })).rejects.toMatchObject({ exitCode: EXIT.usage });
    }
    const { c } = ctx({ env: { SSH_ORIGINAL_COMMAND: `attach ${THREAD}` } });
    const seen: { view?: string; window?: string } = {};
    expect(await sshAttachCommand(c, [], { tmux, isTty: true, spawn: ptySpawn(seen) })).toBe(0);
    expect(seen.window).toBe(THREAD);
  });
});
