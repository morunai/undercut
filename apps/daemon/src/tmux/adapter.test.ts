/**
 * Integration tests against a real tmux server on a private socket (never the default server).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import type { TmuxAdapter } from "../interfaces";
import { fakeClaudeBin, tempDir, testTmuxSocket } from "../testing";
import { dormantCommand } from "../threads/launch";
import { ptyExhausted, tmuxError } from "./adapter";
import { CliTmuxServer, createTmux } from "./server";

const socket = `${testTmuxSocket()}-tmux`;
let tmux: TmuxAdapter;
let dir: string;
let dumpScript: string;

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await Bun.sleep(25);
  }
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

async function expectCcxError(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).code).toBe(code as CcxError["code"]);
}

beforeAll(() => {
  dir = tempDir("tmux-");
  dumpScript = join(dir, "dump.js");
  writeFileSync(
    dumpScript,
    `require("node:fs").writeFileSync(process.env.DUMP_OUT, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), thread: process.env.CCX_THREAD_ID, extra: process.env.EXTRA,
    }));
    setInterval(() => {}, 1 << 30);`,
  );
  tmux = createTmux({ socket, sessionName: "ccx", submitDelayMs: 50 });
});

afterAll(() => {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

describe("TmuxAdapter (real tmux, private socket)", () => {
  test("no server: listWindows is empty and serverRunning is false", async () => {
    expect(await tmux.serverRunning()).toBe(false);
    expect(await tmux.listWindows()).toEqual([]);
    expect(await tmux.hasWindow("thr_none")).toBe(false);
    expect(await tmux.killWindow("thr_none")).toBe(false);
  });

  test("ensureSession is idempotent and concurrency-safe; placeholder is hidden", async () => {
    await Promise.all([tmux.ensureSession(), tmux.ensureSession(), tmux.ensureSession()]);
    await tmux.ensureSession();
    expect(await tmux.serverRunning()).toBe(true);
    expect(await tmux.listWindows()).toEqual([]);
    const sessions = spawnSync("tmux", ["-L", socket, "list-sessions", "-F", "#{session_name}"]).stdout.toString();
    expect(sessions.trim()).toBe("ccx");
  });

  test("newWindow execs argv verbatim with env and cwd (no shell, no tmux command splitting)", async () => {
    const out = join(dir, "dump1.json");
    const marker = join(dir, "pwned");
    const args = [
      "",
      "line\n",
      "a b",
      "semi;",
      ";",
      "kill-server",
      "back\\;",
      "$HOME",
      "`id`",
      `#(touch ${marker})`,
      "-x",
      "{",
    ];
    await tmux.newWindow("thr_argv", dir, { CCX_THREAD_ID: "thr_argv", DUMP_OUT: out, EXTRA: "v;x" }, [
      process.execPath,
      dumpScript,
      ...args,
    ]);
    const dump = await waitFor(() => readJson(out));
    expect(dump.argv).toEqual(args);
    expect(dump.thread).toBe("thr_argv");
    expect(dump.extra).toBe("v;x");
    expect(String(dump.cwd)).toEndWith(dir.split("/").pop() as string);
    expect(await tmux.serverRunning()).toBe(true);
    expect(Bun.file(marker).size).toBe(0);
    const win = (await tmux.listWindows()).find((w) => w.name === "thr_argv");
    expect(win?.paneDead).toBe(false);
    expect(win?.panePid).toBeGreaterThan(0);
  });

  test("cwd with # is not format-expanded; missing/relative cwd is rejected", async () => {
    const odd = join(dir, "h#{x}#(y)");
    mkdirSync(odd);
    const out = join(dir, "dump2.json");
    await tmux.newWindow("thr_cwd", odd, { DUMP_OUT: out }, [process.execPath, dumpScript]);
    const dump = await waitFor(() => readJson(out));
    expect(String(dump.cwd)).toEndWith("h#{x}#(y)");
    await expectCcxError(tmux.newWindow("thr_nocwd", join(dir, "missing"), {}, ["sleep", "1"]), "not_found");
    await expectCcxError(tmux.newWindow("thr_relcwd", "relative", {}, ["sleep", "1"]), "bad_request");
    expect(await tmux.hasWindow("thr_nocwd")).toBe(false);
  });

  test("single-element argv is exec'd verbatim (path with spaces and quotes)", async () => {
    const sub = join(dir, "it's a dir");
    mkdirSync(sub);
    const script = join(sub, "run me.sh");
    const out = join(dir, "single.txt");
    writeFileSync(script, `#!/bin/sh\necho "ran $#" > "${out}"\nexec sleep 100\n`, { mode: 0o755 });
    await tmux.newWindow("thr_single", dir, {}, [script]);
    expect(await waitFor(() => readFileSync(out, "utf8").trim() || undefined)).toBe("ran 0");
  });

  test("rejects duplicate windows, bad names, bad env keys and empty commands", async () => {
    await expectCcxError(tmux.newWindow("thr_argv", dir, {}, ["sleep", "1"]), "conflict");
    for (const bad of ["", "a:b", "a.b", "a b", "123", "_ccx", "x;y", "#{x}"]) {
      await expectCcxError(tmux.newWindow(bad, dir, {}, ["sleep", "1"]), "bad_request");
    }
    await expectCcxError(tmux.newWindow("thr_env", dir, { "A=B": "x" }, ["sleep", "1"]), "bad_request");
    await expectCcxError(tmux.newWindow("thr_env", dir, { A: "x;" }, ["sleep", "1"]), "bad_request");
    await expectCcxError(tmux.newWindow("thr_env", dir, {}, []), "bad_request");
    expect(await tmux.hasWindow("thr_env")).toBe(false);
  });

  test("remain-on-exit keeps an instantly-exiting pane; respawn restarts it", async () => {
    await tmux.newWindow("thr_dead", dir, {}, ["/bin/sh", "-c", "exit 3"]);
    const dead = await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === "thr_dead" && w.paneDead));
    expect(dead.paneDead).toBe(true);
    expect(dead.paneDeadSignal).toBeUndefined();
    // A process a signal ended has no exit status, only the signal.
    await tmux.newWindow("thr_segv", dir, {}, ["/bin/sh", "-c", "kill -SEGV $$"]);
    const segv = await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === "thr_segv" && w.paneDead));
    // Its name, or its number on Linux.
    expect(["segv", "11"]).toContain(segv.paneDeadSignal as string);
    expect(segv.paneDeadStatus).toBeUndefined();
    await tmux.killWindow("thr_segv");
    const out = join(dir, "respawn.json");
    await tmux.respawn("thr_dead", dir, { DUMP_OUT: out, CCX_THREAD_ID: "thr_dead" }, [
      process.execPath,
      dumpScript,
      "again;",
    ]);
    const dump = await waitFor(() => readJson(out));
    expect(dump.argv).toEqual(["again;"]);
    expect(dump.thread).toBe("thr_dead");
    const alive = (await tmux.listWindows()).find((w) => w.name === "thr_dead");
    expect(alive?.paneDead).toBe(false);
    await expectCcxError(tmux.respawn("thr_missing", dir, {}, ["sleep", "1"]), "not_found");
  });

  test("paste delivers literal text then Enter; sendKeys sends key names", async () => {
    await tmux.newWindow("thr_fake", dir, { CCX_THREAD_ID: "thr_fake" }, [fakeClaudeBin()]);
    await waitFor(async () => (await tmux.capture("thr_fake")).includes("fake-claude thread: thr_fake") || undefined);
    const text = `hello; "world" $HOME \`id\` #(x) ;`;
    await tmux.paste("thr_fake", text);
    await waitFor(async () => (await tmux.capture("thr_fake")).includes(`fake-claude got: ${text}`) || undefined);
    await tmux.paste("thr_fake", "typed", { submit: false });
    await Bun.sleep(100);
    expect(await tmux.capture("thr_fake")).not.toContain("fake-claude got: typed");
    await tmux.sendKeys("thr_fake", ["Enter"]);
    await waitFor(async () => (await tmux.capture("thr_fake")).includes("fake-claude got: typed") || undefined);
    // No paste buffers are left behind.
    const buffers = spawnSync("tmux", ["-L", socket, "list-buffers"]).stdout.toString();
    expect(buffers).not.toContain("ccx-");
    // C-d ends fake-claude's read loop; the pane stays (dead) thanks to remain-on-exit.
    await tmux.sendKeys("thr_fake", ["C-d"]);
    await waitFor(async () => (await tmux.listWindows()).find((w) => w.name === "thr_fake" && w.paneDead));
    for (const bad of ["hello world", "a;b", "", "#(x)", "Enter;"]) {
      await expectCcxError(tmux.sendKeys("thr_fake", [bad]), "bad_request");
    }
  });

  test("paste uses bracketed paste when the app enables it", async () => {
    const out = join(dir, "bracketed.txt");
    const script = `printf '\\033[?2004h'; IFS= read -r line; printf '%s' "$line" | od -c > '${out}'; sleep 100`;
    await tmux.newWindow("thr_bp", dir, {}, ["/bin/sh", "-c", script]);
    await Bun.sleep(200);
    await tmux.paste("thr_bp", "hi");
    const dumped = await waitFor(() => readFileSync(out, "utf8").trim() || undefined);
    expect(dumped).toContain("[   2   0   0   ~   h   i 033   [   2   0   1   ~");
  });

  test("paste drops control characters: user text cannot end the bracketed paste early", async () => {
    const out = join(dir, "bracketed-esc.txt");
    const script = `printf '\\033[?2004h'; IFS= read -r line; printf '%s' "$line" | od -c > '${out}'; sleep 100`;
    await tmux.newWindow("thr_bp2", dir, {}, ["/bin/sh", "-c", script]);
    await Bun.sleep(200);
    await tmux.paste("thr_bp2", "a\x1b[201~b\x00\x7f");
    const raw = await waitFor(() => readFileSync(out, "utf8").trim() || undefined);
    // od -c output without offsets/line wraps: one paste start, the text minus ESC/NUL/DEL, one end.
    const dumped = raw.replace(/^\d+/gm, "").replace(/\s+/g, " ").trim();
    expect(dumped).toBe("033 [ 2 0 0 ~ a [ 2 0 1 ~ b 033 [ 2 0 1 ~");
  });

  test("capture supports scrollback and ansi; missing windows are not_found", async () => {
    const script =
      "i=0; while [ $i -lt 200 ]; do echo line$i; i=$((i+1)); done; printf '\\033[31mred\\033[0m\\n'; sleep 100";
    await tmux.newWindow("thr_cap", dir, {}, ["/bin/sh", "-c", script]);
    await waitFor(async () => (await tmux.capture("thr_cap")).includes("red") || undefined);
    const visible = await tmux.capture("thr_cap");
    expect(visible).not.toContain("line0\n");
    expect(await tmux.capture("thr_cap", { scrollback: 1000 })).toContain("line0\n");
    expect(visible).not.toContain("\x1b[31m");
    expect(await tmux.capture("thr_cap", { ansi: true })).toContain("\x1b[31m");
    await expectCcxError(tmux.capture("thr_missing"), "not_found");
    await expectCcxError(tmux.paste("thr_missing", "x"), "not_found");
    await expectCcxError(tmux.sendKeys("thr_missing", ["Enter"]), "not_found");
  });

  test("a legacy dormant placeholder is recognised by its marker, a plain `sleep` is not", async () => {
    await tmux.newWindow("thr_dorm", dir, {}, dormantCommand("thr_dorm"));
    await tmux.newWindow("thr_usersleep", dir, {}, ["sleep", "600"]);
    const deadline = Date.now() + 5000;
    let wins = await tmux.listWindows();
    const asleep = (name: string) => wins.some((w) => w.name === name && w.currentCommand === "sleep");
    while (!(asleep("thr_dorm") && asleep("thr_usersleep")) && Date.now() < deadline) {
      await Bun.sleep(25);
      wins = await tmux.listWindows();
    }
    expect(wins.find((w) => w.name === "thr_dorm")?.legacyDormant).toBe(true);
    const user = wins.find((w) => w.name === "thr_usersleep");
    expect(user?.currentCommand).toBe("sleep");
    expect(user?.legacyDormant).toBeUndefined();
    await tmux.killWindow("thr_dorm");
    await tmux.killWindow("thr_usersleep");
  });

  test("`ccx-dormant` inside a running command (a claude prompt, a path) never marks it as a placeholder", async () => {
    // A claude whose first prompt mentions the marker (its argv), and a sleeping one whose argv carries it mid-way.
    await tmux.newWindow("thr_prompt", dir, {}, [
      "/bin/sh",
      "-c",
      "read x",
      "claude",
      "Investigate the ccx-dormant placeholder.",
    ]);
    await tmux.newWindow("thr_mid", dir, {}, ["/bin/sh", "-c", "exec sleep 600", "ccx-dormant", "thr_mid", "x"]);
    // The exact placeholder arguments of *another* window.
    await tmux.newWindow("thr_other", dir, {}, dormantCommand("thr_dorm"));
    const deadline = Date.now() + 5000;
    let wins = await tmux.listWindows();
    const ready = () =>
      ["thr_mid", "thr_other"].every((n) => wins.some((w) => w.name === n && w.currentCommand === "sleep"));
    while (!ready() && Date.now() < deadline) {
      await Bun.sleep(25);
      wins = await tmux.listWindows();
    }
    for (const name of ["thr_prompt", "thr_mid", "thr_other"]) {
      expect(wins.find((w) => w.name === name)?.legacyDormant).toBeUndefined();
      await tmux.killWindow(name);
    }
  });

  test("killWindow removes a window and reports absence; the session survives", async () => {
    expect(await tmux.killWindow("thr_cap")).toBe(true);
    expect(await tmux.killWindow("thr_cap")).toBe(false);
    expect(await tmux.hasWindow("thr_cap")).toBe(false);
    for (const w of await tmux.listWindows()) await tmux.killWindow(w.name);
    expect(await tmux.listWindows()).toEqual([]);
    expect(await tmux.serverRunning()).toBe(true);
  });

  test("ensureSession recreates the session after the server is killed", async () => {
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    expect(await tmux.serverRunning()).toBe(false);
    await tmux.newWindow("thr_after", dir, {}, ["sleep", "100"]);
    expect((await tmux.listWindows()).map((w) => w.name)).toEqual(["thr_after"]);
  });
});

describe("QA P2: pty exhaustion and the live shell count", () => {
  test("`fork failed: Device not configured` is a 503 that names the cause and the way out", () => {
    const err = tmuxError("new-window", {
      code: 1,
      stdout: "",
      stderr: "respawn pane failed: fork failed: Device not configured",
    });
    expect(err.code).toBe("unavailable");
    expect(err.message).toContain("no free terminal");
    expect(err.message).toContain("Device not configured");
    expect(err.message).toContain("Close shells you no longer use");
    expect(ptyExhausted("forkpty: out of pty devices")?.code).toBe("unavailable");
    expect(ptyExhausted("duplicate session: ccx")).toBeUndefined();
    expect(tmuxError("new-window", { code: 1, stdout: "", stderr: "bad option" }).code).toBe("internal");
  });

  test("a refusal that passes is retried; one that lasts is reported, and no window stays behind", async () => {
    const own = `${testTmuxSocket()}-refuse`;
    class Refusing extends CliTmuxServer {
      refusals = 0;
      protected override async run(args: readonly string[], stdin?: string) {
        const r = await super.run(args, stdin);
        if (!args.includes("new-window") || this.refusals === 0) return r;
        this.refusals--;
        return { ...r, code: 1, stderr: "respawn pane failed: fork failed: Device not configured" };
      }
    }
    const t = new Refusing({ socket: own, sessionName: "ccx" });
    const names = async () => (await t.listWindows()).map((w) => w.name);
    try {
      t.refusals = 2;
      // An instant exit still leaves the dead pane and ccx's marks, as without the refusal.
      await t.newWindow("thr_a", dir, { CCX_X: "1" }, ["/bin/sh", "-c", 'exit "$((CCX_X + 6))"']);
      const win = await waitFor(async () => (await t.listWindows()).find((w) => w.name === "thr_a" && w.paneDead));
      expect(win).toMatchObject({ managed: true, paneDeadStatus: 7 });
      t.refusals = 2;
      await t.newLazyWindow({ name: "thr_l", cwd: dir, launch: { cwd: dir, env: {}, cmd: ["/bin/sleep", "30"] } });
      expect(await t.isLazy("thr_l")).toBe(true);
      expect(await t.tryRelease("thr_l")).toBe(true);
      await t.killWindow("thr_l");
      t.refusals = 3;
      await expect(t.newWindow("thr_b", dir, {}, ["/bin/sleep", "30"])).rejects.toMatchObject({ code: "unavailable" });
      expect(await names()).toEqual(["thr_a"]);
    } finally {
      spawnSync("tmux", ["-L", own, "kill-server"], { stdio: "ignore" });
    }
  });

  test("livePanes counts live panes once (no server: 0)", async () => {
    const own = `${testTmuxSocket()}-panes`;
    const t = createTmux({ socket: own, sessionName: "ccx" }) as TmuxAdapter & {
      livePanes(): Promise<number | undefined>;
    };
    try {
      expect(await t.livePanes()).toBe(0);
      await t.ensureSession();
      await t.newWindow("thr_a", dir, {}, ["/bin/sleep", "30"]);
      await t.newWindow("thr_b", dir, {}, ["/bin/sleep", "30"]);
      // The hidden placeholder window holds a pty too.
      expect(await t.livePanes()).toBe(3);
    } finally {
      spawnSync("tmux", ["-L", own, "kill-server"], { stdio: "ignore" });
    }
  });
});
