/**
 * CliTmuxServer against a real tmux server on a private socket (`ccx-test-<pid>-srv`), with a fake TUI instead
 * of claude. Never the default server, never `-L ccx`.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import type { LaunchSpec } from "../interfaces";
import { tempDir } from "../testing";
import { wrapLaunchCommand } from "../threads/launch";
import { StaggeredReleaser } from "./release";
import { type CliTmuxServer, createTmuxServer } from "./server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil, writeFakeTui } from "./testkit";

setDefaultTimeout(30_000);

const socket = privateSocket("srv");
let tmux: CliTmuxServer;
let fake: { bin: string; dir: string };
let cwd: string;

/** Launch spec in the D27 shape (`env -u … CCX_THREAD_ID=… fake-tui …`) with no -e env at all. */
function launch(threadId: string, ...args: string[]): LaunchSpec {
  const env = { CCX_THREAD_ID: threadId, CCX_DAEMON_URL: "http://127.0.0.1:1" };
  return {
    cwd,
    env: {},
    cmd: wrapLaunchCommand({ claudeBin: fake.bin, daemonUrl: "", home: "" }, env, [fake.bin, ...args]),
  };
}

function launches(threadId: string): Array<Record<string, string>> {
  const file = join(fake.dir, `${threadId}.json`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function expectCode(p: Promise<unknown>, code: CcxError["code"]): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code);
}

beforeAll(async () => {
  fake = writeFakeTui();
  cwd = tempDir("srv-cwd-");
  // The daemon's own env leaks Claude Code / Orca vars: the server must not hand them to windows (D27).
  tmux = createTmuxServer({
    socket,
    sessionName: "ccx",
    // …and, like launchd, gives it no locale: the server gets a UTF-8 LANG.
    env: {
      ...process.env,
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      ORCA_TEST: "1",
      LANG: undefined,
      LC_ALL: undefined,
      LC_CTYPE: undefined,
    },
    localeEnv: { LANG: "en_US.UTF-8" },
  });
  await tmux.configureServer({ paneDiedCommand: "true #{window_name} #{pane_dead_status}" });
});

afterAll(() => killTestServer(socket));

describe("server configuration (D27, D29.5)", () => {
  test("options, hooks and a scrubbed global environment", async () => {
    expect(tmuxRaw(socket, "show-options", "-s", "focus-events")).toBe("focus-events on");
    expect(tmuxRaw(socket, "show-options", "-g", "-w", "remain-on-exit")).toBe("remain-on-exit on");
    // Truecolor and the extended underline styles / colour for the attached client (TERM=xterm-256color).
    expect(tmuxRaw(socket, "show-options", "-s", "terminal-features")).toContain(
      "terminal-features[90] xterm-256color:RGB:usstyle:hyperlinks",
    );
    const hooks = tmuxRaw(socket, "show-hooks", "-g");
    expect(hooks).toContain("session-window-changed[0] run-shell -C");
    expect(hooks).toContain("client-attached[0] run-shell -C");
    expect(tmuxRaw(socket, "show-hooks", "-g", "-w")).toMatch(/pane-died\[0\] run-shell -b .true #\{window_name\}/);
    const env = tmuxRaw(socket, "show-environment", "-g");
    expect(env).not.toMatch(/^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|ORCA_)/m);
    // Claude Code caps itself to 256 colours inside tmux without this.
    expect(env).toMatch(/^CLAUDE_CODE_TMUX_TRUECOLOR=1$/m);
    expect(env).toMatch(/^COLORTERM=truecolor$/m);
    // Without it, pbcopy in a window reads UTF-8 as MacRoman ("có" → "c√≥").
    expect(env).toMatch(/^LANG=en_US\.UTF-8$/m);
  });

  test("a server started without a locale gets a UTF-8 LANG; one that has a locale keeps it", async () => {
    const sock = privateSocket("srv-locale");
    const noLocale = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k !== "LANG" && k !== "LC_ALL" && k !== "LC_CTYPE"),
    );
    try {
      // Started by an older daemon under launchd: no locale anywhere in the server.
      spawnSync("tmux", ["-L", sock, "new-session", "-d", "-s", "ccx", "sleep", "600"], { env: noLocale });
      expect(tmuxRaw(sock, "show-environment", "-g")).not.toMatch(/^(LANG|LC_ALL|LC_CTYPE)=/m);
      const daemon = () =>
        createTmuxServer({ socket: sock, sessionName: "ccx", env: noLocale, localeEnv: { LANG: "en_US.UTF-8" } });
      await daemon().configureServer({ paneDiedCommand: "" });
      expect(tmuxRaw(sock, "show-environment", "-g", "LANG")).toBe("LANG=en_US.UTF-8");

      // A locale the server already has (started from a terminal) is kept.
      tmuxRaw(sock, "set-environment", "-g", "LANG", "fr_FR.UTF-8");
      await daemon().configureServer({ paneDiedCommand: "" });
      expect(tmuxRaw(sock, "show-environment", "-g", "LANG")).toBe("LANG=fr_FR.UTF-8");
    } finally {
      killTestServer(sock);
    }
  });

  test("a server that outlived the daemon loses stale per-window CCX_* vars (global and session env)", async () => {
    const sock = privateSocket("srv-stale");
    try {
      // An older daemon started from a ccx terminal tab: its env (CCX_REAL_CLAUDE = the shim!) became the server's.
      spawnSync("tmux", ["-L", sock, "new-session", "-d", "-s", "ccx", "sleep", "600"], {
        env: { ...process.env, CCX_REAL_CLAUDE: "/h/shim/claude", CCX_THREAD_ID: "thr_old", CCX_HOME: "/h" },
      });
      tmuxRaw(sock, "set-environment", "-t", "=ccx", "CCX_SHIM_DIR", "/h/shim");
      expect(tmuxRaw(sock, "show-environment", "-g")).toContain("CCX_REAL_CLAUDE=/h/shim/claude");
      await createTmuxServer({ socket: sock, sessionName: "ccx" }).configureServer({ paneDiedCommand: "" });
      const global = tmuxRaw(sock, "show-environment", "-g");
      expect(global).not.toMatch(/^(CCX_REAL_CLAUDE|CCX_THREAD_ID)=/m);
      expect(global).toContain("CCX_HOME=/h"); // not per-window: kept
      expect(tmuxRaw(sock, "show-environment", "-t", "=ccx")).not.toMatch(/^CCX_SHIM_DIR=/m);
    } finally {
      killTestServer(sock);
    }
  });

  test("configureServer is idempotent and refuses a pane-died command that could break out of its quotes", async () => {
    await tmux.configureServer({ paneDiedCommand: "" });
    expect(tmuxRaw(socket, "show-hooks", "-g", "-w")).not.toContain("pane-died[0]");
    await expectCode(tmux.configureServer({ paneDiedCommand: "x' ; kill-server ; '" }), "bad_request");
    await tmux.configureServer({ paneDiedCommand: "true" });
  });

  test("the user's default socket is never used: no socket means `-L ccx`", () => {
    const t = createTmuxServer({ sessionName: "ccx" });
    expect(t.socket).toBe("ccx");
    expect(t.attachArgv("ccx-view-a").slice(1)).toEqual(["-u", "-L", "ccx", "attach-session", "-t", "=ccx-view-a"]);
  });
});

describe("lazy windows (D29)", () => {
  test("a placeholder starts nothing until released, then execs the launch with its env, exactly once", async () => {
    const ref = await tmux.newLazyWindow({ name: "thr_lazy1", cwd, launch: launch("thr_lazy1", "--resume", "s1") });
    expect(ref.paneId).toMatch(/^%\d+$/);
    expect(ref.windowId).toMatch(/^@\d+$/);
    expect(await tmux.paneRef("thr_lazy1")).toEqual(ref);
    await waitUntil(async () => (await tmux.capturePane(ref.paneId)).includes("waiting for tab to open"));
    await Bun.sleep(200);
    expect(launches("thr_lazy1")).toEqual([]);
    expect(await tmux.isLazy("thr_lazy1")).toBe(true);

    expect(await tmux.tryRelease("thr_lazy1")).toBe(true);
    const [first] = await waitUntil(() => {
      const l = launches("thr_lazy1");
      return l.length ? l : undefined;
    });
    expect(first).toMatchObject({ argv: "--resume s1", thread: "thr_lazy1", cwd, claudecode: "", orca: "" });
    expect(await tmux.isLazy("thr_lazy1")).toBe(false);
    // D28: the pane process itself became the launched program (exec chain, same pid).
    const win = (await tmux.listWindows()).find((w) => w.name === "thr_lazy1");
    expect(win?.panePid).toBe(Number(first?.pid));

    expect(await tmux.tryRelease("thr_lazy1")).toBe(false);
    await tmux.release("thr_lazy1");
    await Bun.sleep(200);
    expect(launches("thr_lazy1")).toHaveLength(1);
  });

  test("releases never leave a latch behind for the next placeholder of the same thread", async () => {
    await tmux.newLazyWindow({ name: "thr_latch", cwd, launch: launch("thr_latch") });
    expect(await tmux.tryRelease("thr_latch")).toBe(true);
    await waitUntil(() => launches("thr_latch").length === 1);
    // Extra opens / switches after the release must not signal anything.
    await tmux.release("thr_latch");
    const view = await tmux.createView("latch", "thr_latch");
    await tmux.killView(view);
    await tmux.killWindow("thr_latch");

    await tmux.newLazyWindow({ name: "thr_latch", cwd, launch: launch("thr_latch") });
    await Bun.sleep(500);
    expect(launches("thr_latch")).toHaveLength(1);
    expect(await tmux.isLazy("thr_latch")).toBe(true);
    await tmux.killWindow("thr_latch");
  });

  test("a window switch in a view releases through the hook, once (D29.5, D32)", async () => {
    await tmux.newLazyWindow({ name: "thr_hook", cwd, launch: launch("thr_hook") });
    await tmux.newLazyWindow({ name: "thr_other", cwd, launch: launch("thr_other") });
    const view = await tmux.createView("hooktest", "thr_hook");
    await waitUntil(() => launches("thr_hook").length === 1);
    // Back and forth: the second switch to thr_hook must not signal again.
    await tmux.selectWindow(view, "thr_other");
    await tmux.selectWindow(view, "thr_hook");
    await Bun.sleep(300);
    expect(launches("thr_hook")).toHaveLength(1);
    expect(launches("thr_other")).toHaveLength(1);
    expect(await tmux.killView(view)).toBe(true);
    expect(await tmux.killView(view)).toBe(false);
  });

  test("a held placeholder (session open in another terminal) is released by nothing until freed", async () => {
    await tmux.newLazyWindow({ name: "thr_held", cwd, launch: launch("thr_held") });
    await tmux.setHold("thr_held", true);
    expect(await tmux.tryRelease("thr_held")).toBe(false);
    const view = await tmux.createView("heldview", "thr_held"); // attach + select fire the release hooks
    await Bun.sleep(300);
    expect(launches("thr_held")).toEqual([]);
    expect(await tmux.isLazy("thr_held")).toBe(true);
    await tmux.setHold("thr_held", false);
    expect(await tmux.tryRelease("thr_held")).toBe(true);
    await waitUntil(() => launches("thr_held").length === 1);
    await tmux.killView(view);
  });

  test("respawn of a lazy window clears its mark (no signal to a channel nobody waits on)", async () => {
    await tmux.newLazyWindow({ name: "thr_resp", cwd, launch: launch("thr_resp") });
    const ref = await tmux.paneRef("thr_resp");
    await tmux.respawnPane(ref?.paneId as string, launch("thr_resp", "direct"), { kill: true });
    await waitUntil(() => launches("thr_resp").length === 1);
    expect(await tmux.isLazy("thr_resp")).toBe(false);
    expect(await tmux.tryRelease("thr_resp")).toBe(false);
  });

  test("conflicts and bad input", async () => {
    await expectCode(tmux.newLazyWindow({ name: "thr_resp", cwd, launch: launch("thr_resp") }), "conflict");
    await expectCode(tmux.newLazyWindow({ name: "a b", cwd, launch: launch("x") }), "bad_request");
    await expectCode(tmux.release("thr_missing"), "not_found");
    expect(await tmux.paneRef("thr_missing")).toBeUndefined();
  });

  test("StaggeredReleaser spaces real starts and skips no-ops", async () => {
    for (const n of ["thr_s1", "thr_s2"]) await tmux.newLazyWindow({ name: n, cwd, launch: launch(n) });
    const releaser = new StaggeredReleaser(tmux, 400);
    const t0 = performance.now();
    const results = await Promise.all([
      releaser.release("thr_s1"),
      releaser.release("thr_s1"),
      releaser.release("thr_s2"),
    ]);
    expect(results).toEqual([true, false, true]);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(380);
    await waitUntil(() => launches("thr_s2").length === 1);
  });
});

describe("panes by id (D25, D27, D28)", () => {
  test("D27: env in the command survives respawn-pane; dead panes report their status", async () => {
    await tmux.newWindow("thr_pane", cwd, {}, ["/bin/sh", "-c", "exit 3"]);
    const dead = await waitUntil(async () =>
      (await tmux.listWindows()).find((w) => w.name === "thr_pane" && w.paneDead),
    );
    expect(dead.paneDeadStatus).toBe(3);
    await tmux.respawnPane(dead.paneId as string, launch("thr_pane", "--resume", "s2"));
    const [rec] = await waitUntil(() => {
      const l = launches("thr_pane");
      return l.length ? l : undefined;
    });
    expect(rec).toMatchObject({ thread: "thr_pane", argv: "--resume s2", claudecode: "" });
    await expectCode(tmux.respawnPane(dead.paneId as string, launch("thr_pane")), "internal"); // live pane, no kill
    await expectCode(tmux.respawnPane("bogus", launch("thr_pane")), "bad_request");
  });

  test("bracketed paste through a named buffer, keys by name, capture by id", async () => {
    const ref = await tmux.paneRef("thr_pane");
    const pane = ref?.paneId as string;
    await waitUntil(async () => (await tmux.capturePane(pane)).includes("❯"));
    await tmux.pasteBracketed(pane, "hello \x1b[201~world‮\x07 $(id) `x`");
    await tmux.sendKeysToPane(pane, ["Enter"]);
    await waitUntil(async () => (await tmux.capturePane(pane)).includes("fake-tui got:"));
    const screen = await tmux.capturePane(pane);
    expect(screen).toContain("hello [201~world $(id) `x`");
    expect(tmuxRaw(socket, "list-buffers")).toBe(""); // -d deleted the named buffer
    // The last-moment guard says no: the loaded buffer is dropped, nothing reaches the pane.
    await expectCode(tmux.pasteBracketed(pane, "never pasted", { guard: async () => false }), "conflict");
    expect(tmuxRaw(socket, "list-buffers")).toBe("");
    expect(await tmux.capturePane(pane)).not.toContain("never pasted");
    await expectCode(tmux.sendKeysToPane(pane, ["Enter; kill-server"]), "bad_request");
    await expectCode(tmux.capturePane("%999999"), "not_found");
    expect(await tmux.paneWindow(pane)).toBe("thr_pane");
    // Several panes in one tmux call (activity polling); a missing pane fails the whole batch.
    const lazy = (await tmux.paneRef("thr_other"))?.paneId as string;
    const both = await tmux.capturePanes([pane, lazy]);
    expect(both.get(pane)).toBe(await tmux.capturePane(pane));
    expect(both.get(lazy)).toBe(await tmux.capturePane(lazy));
    expect((await tmux.capturePanes([])).size).toBe(0);
    await expect(tmux.capturePanes([pane, "%999999"])).rejects.toThrow();
  });
});

describe("view sessions (D32)", () => {
  test("create, attach marker, list, kill", async () => {
    const view = await tmux.createView("v1", "thr_pane");
    expect(view).toBe("ccx-view-v1");
    expect(await tmux.listViews()).toContain(view);
    expect(tmuxRaw(socket, "display-message", "-p", "-t", `=${view}:`, "#{window_name}")).toBe("thr_pane");
    expect(await tmux.viewClients(view)).toBe(0);
    await expectCode(tmux.createView("v1", "thr_pane"), "conflict");
    await expectCode(tmux.createView("v2", "thr_nope"), "not_found");
    expect(await tmux.listViews()).not.toContain("ccx-view-v2");
    await expectCode(tmux.createView("bad id", "thr_pane"), "bad_request");
    await expectCode(tmux.markAttached("not-a-view"), "bad_request");
    expect(await tmux.killView(view)).toBe(true);
  });

  test("a view shows no tmux status bar (raw thread ids); the ccx session keeps its own", async () => {
    const view = await tmux.createView("v-status", "thr_pane");
    expect(tmuxRaw(socket, "show-options", "-t", `=${view}:`, "status")).toBe("status off");
    expect(tmuxRaw(socket, "show-options", "-t", "=ccx:", "status")).not.toBe("status off");
    expect(tmuxRaw(socket, "show-options", "-g", "status")).toBe("status on");
    expect(await tmux.killView(view)).toBe(true);
  });
});

describe("windows ccx did not create (ADR 0003 §2.4)", () => {
  test("a user shell in session ccx is listed as unmanaged and never matched, respawned, killed or viewed", async () => {
    tmuxRaw(socket, "new-window", "-d", "-t", "=ccx:", "-n", "zsh", "sleep", "300");
    // Even a user window that carries a thread-like name stays the user's when it is not marked.
    tmuxRaw(socket, "new-window", "-d", "-t", "=ccx:", "-n", "notes-thr", "sleep", "300");
    const user = (await tmux.listWindows()).filter((w) => w.name === "zsh" || w.name === "notes-thr");
    expect(user.map((w) => [w.name, w.managed, w.ccxKind])).toEqual([
      ["zsh", false, undefined],
      ["notes-thr", false, undefined],
    ]);
    expect(await tmux.killWindow("zsh")).toBe(false);
    expect(await tmux.paneRef("zsh")).toBeUndefined();
    await expectCode(tmux.createView("v-user", "zsh"), "not_found");
    await expectCode(tmux.respawn("zsh", cwd, {}, ["sleep", "1"]), "not_found");
    expect(tmuxRaw(socket, "list-windows", "-t", "=ccx", "-F", "#{window_name}")).toContain("zsh");

    // What ccx creates is marked.
    await tmux.newWindow("thr_marked", cwd, {}, ["sleep", "300"]);
    await tmux.newWindow("lane_0123456789abcdef", cwd, {}, ["sleep", "300"], { kind: "lane" });
    const marked = (await tmux.listWindows()).filter((w) => w.name === "thr_marked" || w.name.startsWith("lane_"));
    expect(marked.map((w) => [w.name, w.managed, w.ccxKind])).toEqual([
      ["thr_marked", true, "thread"],
      ["lane_0123456789abcdef", true, "lane"],
    ]);
    expect(await tmux.killWindow("thr_marked")).toBe(true);
    expect(await tmux.killWindow("lane_0123456789abcdef")).toBe(true);
    tmuxRaw(socket, "kill-window", "-t", "=ccx:=zsh");
    tmuxRaw(socket, "kill-window", "-t", "=ccx:=notes-thr");
  });
});
