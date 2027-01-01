/**
 * `terminal` threads: the claude shim (run with /bin/sh against a fake claude), the launch spec, and a real shell
 * window on a private tmux socket where typing `claude` runs the fake claude with ccx's hooks injected.
 */
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import { createWorktreeManager } from "../git";
import { createHookIngestService } from "../hooks";
import { createIdProvider } from "../ids";
import type { LaunchMode } from "../interfaces";
import { createRecovery } from "../recovery";
import { createStore, type SqliteStore } from "../store";
import { fakeClaudeBin, tempDir } from "../testing";
import { createTmuxServer } from "../tmux";
import { killTestServer, privateSocket, tmuxRaw } from "../tmux/testkit";
import { ClaudeSettings } from "./claude-settings";
import type { LaunchContext } from "./launch";
import { DaemonThreadService } from "./service";
import { sessionTitleLines } from "./session-title";
import {
  buildTerminalLaunch,
  buildThreadLaunch,
  ensureTerminalFiles,
  isShimFile,
  renderZshFiles,
  resolveRealClaude,
  terminalPaths,
} from "./terminal";

setDefaultTimeout(30_000);

function fakeReal(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "claude");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell script.
  writeFileSync(bin, '#!/bin/sh\necho "real: $* hooks=${CCX_LAUNCH_HOOKS-} cc=${CLAUDECODE-}"\n');
  chmodSync(bin, 0o755);
  return bin;
}

function runShim(shim: string, args: string[], env: Record<string, string>): string {
  const r = spawnSync("/bin/sh", [shim, ...args], { env, encoding: "utf8" });
  return (r.stdout + r.stderr).trim();
}

describe("claude shim", () => {
  const home = realpathSync(tempDir("term-home-"));
  const paths = ensureTerminalFiles(home);
  const shim = join(paths.shimDir, "claude");
  const realDir = join(home, "realbin");
  const real = fakeReal(realDir);
  const base = { PATH: `${paths.shimDir}:${realDir}:/usr/bin:/bin`, HOME: home };

  test("files are written idempotently with the right modes", () => {
    expect(existsSync(shim)).toBe(true);
    const before = readFileSync(shim, "utf8");
    ensureTerminalFiles(home);
    expect(readFileSync(shim, "utf8")).toBe(before);
    expect(spawnSync("/bin/sh", ["-n", shim]).status).toBe(0);
    expect(spawnSync("/bin/sh", ["-n", paths.bashrc]).status).toBe(0);
    for (const name of Object.keys(renderZshFiles())) expect(existsSync(join(paths.zdotdir, name))).toBe(true);
  });

  test("in a ccx terminal: injects --settings / --mcp-config and CCX_LAUNCH_HOOKS; unsets CLAUDECODE", () => {
    const env = {
      ...base,
      CCX_THREAD_ID: "thr_t",
      CCX_SETTINGS: "/h/launch-settings.json",
      CCX_MCP_CONFIG: "/h/mcp.json",
      CLAUDECODE: "1",
    };
    expect(runShim(shim, ["--resume", "abc"], env)).toBe(
      "real: --mcp-config=/h/mcp.json --settings /h/launch-settings.json --resume abc hooks=1 cc=",
    );
    // The real claude is found on PATH past the shim itself, or taken from CCX_REAL_CLAUDE.
    expect(runShim(shim, [], { ...env, CCX_REAL_CLAUDE: real })).toContain("real: --mcp-config=");
  });

  test("in a ccx terminal: claude gets CLAUDE_CODE_TMUX_TRUECOLOR=1 unless the user set it", () => {
    const dir = join(home, "tcbin");
    mkdirSync(dir, { recursive: true });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell script.
    writeFileSync(join(dir, "claude"), '#!/bin/sh\necho "tc=${CLAUDE_CODE_TMUX_TRUECOLOR-}"\n');
    chmodSync(join(dir, "claude"), 0o755);
    const env = { PATH: `${paths.shimDir}:${dir}:/usr/bin:/bin`, HOME: home, CCX_THREAD_ID: "thr_t" };
    expect(runShim(shim, [], env)).toBe("tc=1");
    expect(runShim(shim, [], { ...env, CLAUDE_CODE_TMUX_TRUECOLOR: "0" })).toBe("tc=0");
  });

  test("a typed claude is offered bypass as ccx's own threads are: once its warning was accepted, and not when turned off", () => {
    const env = { ...base, CCX_THREAD_ID: "thr_t", CLAUDE_CONFIG_DIR: tempDir("typed-") };
    const user = join(env.CLAUDE_CONFIG_DIR, "settings.json");
    const own = join(home, "claude-launch.json");
    const offer = "--allow-dangerously-skip-permissions";
    expect(runShim(shim, ["hi"], env)).toBe("real: hi hooks= cc=");
    writeFileSync(user, JSON.stringify({ skipDangerousModePermissionPrompt: true }, null, 2));
    expect(runShim(shim, ["hi there"], env)).toBe(`real: ${offer} hi there hooks= cc=`);
    expect(runShim(shim, ["-p", "hi"], env)).not.toContain(offer);
    expect(runShim(shim, ["--dangerously-skip-permissions"], env)).toBe(
      "real: --dangerously-skip-permissions hooks= cc=",
    );
    const settings = new ClaudeSettings(home);
    settings.set({ skipPermissions: false, skipLastChecks: false });
    expect(runShim(shim, ["hi"], env)).toContain(offer);
    settings.set({ skipPermissions: false, skipLastChecks: false, offerBypass: false });
    expect(runShim(shim, ["hi"], env)).not.toContain(offer);
    writeFileSync(own, "{");
    expect(runShim(shim, ["hi"], env)).not.toContain(offer);
    rmSync(own);
    writeFileSync(
      user,
      '{"skipDangerousModePermissionPrompt": true, "permissions": {"disableBypassPermissionsMode": "disable"}}',
    );
    expect(runShim(shim, ["hi"], env)).not.toContain(offer);
  });

  test("pass-through: outside ccx, subcommands, print mode", () => {
    expect(runShim(shim, ["hi"], base)).toBe("real: hi hooks= cc=");
    const env = { ...base, CCX_THREAD_ID: "thr_t", CCX_SETTINGS: "/s" };
    expect(runShim(shim, ["mcp", "list"], env)).toBe("real: mcp list hooks= cc=");
    expect(runShim(shim, ["attach", "a1"], env)).toBe("real: attach a1 hooks= cc=");
    expect(runShim(shim, ["--version"], env)).toBe("real: --version hooks= cc=");
    expect(runShim(shim, ["-p", "2+2"], env)).toBe("real: -p 2+2 hooks= cc=");
    expect(runShim(shim, ["x", "--print"], env)).toBe("real: x --print hooks= cc=");
  });

  test("never execs itself: CCX_REAL_CLAUDE pointing at this or another shim, or a shim symlink on PATH", () => {
    const env = { ...base, CCX_THREAD_ID: "thr_t" };
    // What an old daemon put in every terminal window (the bug): the shim itself.
    expect(runShim(shim, ["x"], { ...env, CCX_REAL_CLAUDE: shim })).toBe("real: x hooks= cc=");
    // Another CCX_HOME's shim (recognised by its marker), and a symlink to this shim from another directory.
    const other = ensureTerminalFiles(realpathSync(tempDir("term-other-")));
    const otherShim = join(other.shimDir, "claude");
    expect(runShim(shim, ["x"], { ...env, CCX_REAL_CLAUDE: otherShim })).toBe("real: x hooks= cc=");
    const linkDir = join(home, "linkbin");
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(shim, join(linkDir, "claude"));
    const path = `${paths.shimDir}:${linkDir}:${other.shimDir}:${realDir}:/usr/bin:/bin`;
    expect(runShim(shim, ["x"], { ...env, PATH: path })).toBe("real: x hooks= cc=");
  });

  // macOS: its tr is the one that complains, and its /bin/echo is a program under any name.
  test.skipIf(process.platform !== "darwin")("a binary claude: the shim check prints nothing in a UTF-8 locale", () => {
    const binDir = tempDir("binary-claude-");
    symlinkSync("/bin/echo", join(binDir, "claude"));
    const r = spawnSync("/bin/sh", [shim, "hello"], {
      env: { PATH: `${paths.shimDir}:${binDir}:/usr/bin:/bin`, HOME: home, LANG: "en_US.UTF-8" },
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("hello\n");
  });

  test("a loop the shim cannot see through (a wrapper that execs the shim) stops with exit 126", () => {
    const wrapDir = join(home, "wrapbin");
    mkdirSync(wrapDir, { recursive: true });
    writeFileSync(join(wrapDir, "claude"), `#!/bin/sh\nexec /bin/sh ${shim} "$@"\n`);
    chmodSync(join(wrapDir, "claude"), 0o755);
    const r = spawnSync("/bin/sh", [shim], {
      env: { PATH: `${paths.shimDir}:${wrapDir}:/usr/bin:/bin`, HOME: home, CCX_THREAD_ID: "thr_t" },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(r.status).toBe(126);
    expect(r.stderr).toContain("keeps calling itself");
  });

  test("resolveRealClaude skips the shim directory and any shim file", () => {
    const path = `${paths.shimDir}:${realDir}:/usr/bin`;
    expect(resolveRealClaude("claude", path, paths.shimDir)).toBe(real);
    // Even without being told the shim dir, a file carrying the marker is never returned.
    expect(resolveRealClaude("claude", path)).toBe(real);
    expect(resolveRealClaude(shim, path)).toBeUndefined();
    expect(resolveRealClaude(real, "")).toBe(real);
    expect(resolveRealClaude("claude", `${paths.shimDir}:/usr/bin`, paths.shimDir)).toBeUndefined();
    expect(isShimFile(shim)).toBe(true);
    expect(isShimFile(real)).toBe(false);
  });

  test("no real claude anywhere: exit 127 with a message", () => {
    const r = spawnSync("/bin/sh", [shim], { env: { PATH: `${paths.shimDir}:/usr/bin:/bin` }, encoding: "utf8" });
    expect(r.status).toBe(127);
    expect(r.stderr).toContain("claude not found");
  });
});

describe("terminal launch spec", () => {
  const home = "/h";
  const ctx: LaunchContext = {
    claudeBin: "/opt/claude",
    daemonUrl: "http://127.0.0.1:9",
    home,
    terminal: terminalPaths(home),
    settingsPath: "/h/launch-settings.json",
    mcpConfig: "/h/mcp.json",
    basePath: "/usr/bin:/h/shim:/bin",
    scrubEnv: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x" },
  };
  const thread = { id: "thr_t", cwd: "/repo", kind: "terminal" as const };

  test("zsh gets the wrapper ZDOTDIR; PATH starts with the shim (deduped); hooks env stays out of the shell", () => {
    const spec = buildTerminalLaunch({ ...ctx, shell: "/bin/zsh" }, thread);
    expect(spec.cwd).toBe("/repo");
    expect(spec.env).toMatchObject({
      CCX_THREAD_ID: "thr_t",
      CCX_SHIM_DIR: "/h/shim",
      ZDOTDIR: "/h/shell/zsh",
      CCX_SETTINGS: "/h/launch-settings.json",
      CCX_MCP_CONFIG: "/h/mcp.json",
      CCX_REAL_CLAUDE: "/opt/claude",
      COLORTERM: "truecolor",
      CLAUDE_CODE_TMUX_TRUECOLOR: "1",
      PATH: "/h/shim:/usr/bin:/bin",
    });
    expect(spec.env.CCX_LAUNCH_HOOKS).toBeUndefined();
    expect(spec.cmd.slice(-2)).toEqual(["/bin/zsh", "-l"]);
    expect(spec.cmd).toContain("-u");
    expect(spec.cmd).toContain("CLAUDE_CODE_SESSION_ID");
  });

  test("claudeBin `claude`: CCX_REAL_CLAUDE is the real one past the shim, never the shim", () => {
    const h = realpathSync(tempDir("term-spec-"));
    const t = ensureTerminalFiles(h);
    const realDir = join(h, "realbin");
    const real = fakeReal(realDir);
    const spec = buildTerminalLaunch(
      { ...ctx, home: h, terminal: t, claudeBin: "claude", basePath: `${t.shimDir}:${realDir}:/usr/bin` },
      thread,
    );
    expect(spec.env.PATH?.split(":")[0]).toBe(t.shimDir);
    expect(spec.env.CCX_REAL_CLAUDE).toBe(real);
    // No real claude at all: no CCX_REAL_CLAUDE (the shim searches PATH itself) rather than the shim.
    const none = buildTerminalLaunch(
      { ...ctx, home: h, terminal: t, claudeBin: "claude", basePath: "/nonexistent" },
      thread,
    );
    expect(none.env.CCX_REAL_CLAUDE).toBeUndefined();
  });

  test("bash, fish and other shells", () => {
    expect(buildTerminalLaunch({ ...ctx, shell: "/bin/bash" }, thread).cmd.slice(-4)).toEqual([
      "/bin/bash",
      "--rcfile",
      "/h/shell/bashrc",
      "-i",
    ]);
    expect(buildTerminalLaunch({ ...ctx, shell: "/opt/fish" }, thread).cmd.slice(-4, -1)).toEqual([
      "/opt/fish",
      "-l",
      "-C",
    ]);
    expect(buildTerminalLaunch({ ...ctx, shell: "/bin/sh" }, thread).cmd.slice(-2)).toEqual(["/bin/sh", "-l"]);
  });

  test("recovery resumes a running claude once; other kinds still launch claude", () => {
    const running = { ...thread, claudeRunning: true, activeSessionId: "sess-1" };
    const resume = { kind: "resume", sessionId: "sess-1" } as const;
    const resumed = (mode: LaunchMode, opts = {}) =>
      buildThreadLaunch(ctx, running, mode, undefined, opts).env.CCX_RESUME_SESSION;
    expect(resumed(resume, { recovering: true })).toBe("sess-1");
    expect(resumed({ kind: "new" }, { recovering: true })).toBeUndefined(); // it never had a message
    expect(resumed(resume)).toBeUndefined();
    const claude = buildThreadLaunch(ctx, { ...thread, kind: "task" }, { kind: "new" });
    expect(claude.cmd.slice(-4)).toEqual(["--mcp-config", "/h/mcp.json", "--settings", "/h/launch-settings.json"]);
    expect(() => buildTerminalLaunch({ ...ctx, terminal: undefined }, thread)).toThrow(CcxError);
  });
});

describe("terminal threads in tmux", () => {
  const SESSION = "ccxterm";
  const socket = privateSocket("term");
  const tmux = createTmuxServer({ socket, sessionName: SESSION, submitDelayMs: 30 });
  const home = realpathSync(tempDir("term-svc-home-"));
  const userHome = realpathSync(tempDir("term-user-"));
  // The test's "user": an empty zsh setup, so no real rc file is ever sourced.
  writeFileSync(join(userHome, ".zshrc"), "export CCX_TEST_USER_RC=1\nPATH=/usr/bin:/bin\n");
  const ctx: LaunchContext = {
    claudeBin: fakeClaudeBin(),
    daemonUrl: "http://127.0.0.1:1",
    home,
    terminal: ensureTerminalFiles(home),
    settingsPath: join(home, "launch-settings.json"),
    shell: "/bin/zsh",
  };
  let store: SqliteStore;
  let bus: InMemoryEventBus;
  let svc: DaemonThreadService;
  let repo: string;
  const savedZdotdir = process.env.ZDOTDIR;

  const screen = async (name: string) => (await tmux.capture(name, { scrollback: 100 })).replace(/\n/g, "");
  async function until(name: string, text: string, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await screen(name)).includes(text)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for "${text}" in:\n${await screen(name)}`);
      await Bun.sleep(50);
    }
  }

  const type = (name: string, text: string) => {
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${name}`, "-l", text);
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${name}`, "Enter");
  };

  const makeSvc = (launch: LaunchContext, over: Partial<ConstructorParameters<typeof DaemonThreadService>[0]> = {}) =>
    new DaemonThreadService({
      store,
      tmux,
      worktrees: createWorktreeManager(),
      bus,
      ids: createIdProvider(),
      clock: systemClock,
      launch,
      trustProbe: false,
      ...over,
    });
  const ingestFor = (service: DaemonThreadService) =>
    createHookIngestService({
      store,
      bus,
      threads: service,
      clock: systemClock,
      ids: createIdProvider(),
      exportsDir: tempDir("term-exports-"),
      rateLimit: false,
    });
  const paneCommand = async (name: string) => (await tmux.listWindows()).find((w) => w.name === name)?.currentCommand;
  async function untilCommand(name: string, command: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while ((await paneCommand(name)) !== command) {
      if (Date.now() > deadline) throw new Error(`${command} did not become the foreground of ${name}`);
      await Bun.sleep(25);
    }
  }
  /** What the resumed claude's hooks do: SessionStart once its command line shows on screen. */
  async function sessionStartWhenShown(service: DaemonThreadService, threadId: string, sid: string): Promise<void> {
    await until(threadId, `--resume ${sid}`);
    await ingestFor(service).ingest({
      hookEvent: "SessionStart",
      threadId,
      payload: { session_id: sid, source: "resume", cwd: repo },
    });
  }

  beforeEach(() => {
    process.env.ZDOTDIR = userHome;
    store = createStore({ path: ":memory:", clock: systemClock });
    bus = new InMemoryEventBus();
    svc = makeSvc(ctx);
    repo = join(realpathSync(tempDir("term-repo-")), "app");
    mkdirSync(repo);
    spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "f"), "x");
    spawnSync("git", ["-C", repo, "add", "."]);
    spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
  });

  afterAll(() => {
    if (savedZdotdir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = savedZdotdir;
    killTestServer(socket);
  });

  test("a shell in the project folder; `claude` there runs with ccx hooks; hooks track it; the shell stays", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "term" });
    expect(thread).toMatchObject({ kind: "terminal", status: "idle", cwd: repo });
    expect(thread.claudeRunning).toBeUndefined();
    await expect(svc.createThread({ repoPath: repo, kind: "terminal", prompt: "hi" })).rejects.toThrow(/no prompt/);

    // The user's rc ran (it even reset PATH), and the shim still comes first.
    type(thread.tmuxWindow, 'echo "rc=$CCX_TEST_USER_RC pwd=$PWD"; command -v claude');
    await until(thread.tmuxWindow, `rc=1 pwd=${repo}`);
    await until(thread.tmuxWindow, join(home, "shim", "claude"));

    // No claude yet: prompts are refused (they would run as shell commands).
    await expect(svc.sendPrompt(thread.id, { text: "rm -rf /" })).rejects.toThrow(/no claude is running/);

    type(thread.tmuxWindow, "claude --resume s1");
    await until(thread.tmuxWindow, `fake-claude args: --settings ${join(home, "launch-settings.json")} --resume s1`);
    await until(thread.tmuxWindow, "hooks: 1");

    // Hooks from that claude (CCX_THREAD_ID inherited) make it the thread's session.
    const ingest = createHookIngestService({
      store,
      bus,
      threads: svc,
      clock: systemClock,
      ids: createIdProvider(),
      exportsDir: tempDir("term-exports-"),
      rateLimit: false,
    });
    await ingest.ingest({
      hookEvent: "SessionStart",
      threadId: thread.id,
      payload: { session_id: "s1", source: "resume", cwd: repo },
    });
    expect(store.getThread(thread.id)).toMatchObject({ activeSessionId: "s1", claudeRunning: true, status: "idle" });
    await ingest.ingest({
      hookEvent: "SessionEnd",
      threadId: thread.id,
      payload: { session_id: "s1", reason: "exit" },
    });
    const after = store.getThread(thread.id);
    expect(after?.status).toBe("idle"); // not `exited`: the shell is still there
    expect(after?.claudeRunning).toBeUndefined();

    // Recovery after tmux died: the shell comes back and resumes the session that was running.
    store.updateThread(thread.id, { claudeRunning: true });
    await tmux.killWindow(thread.tmuxWindow);
    await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock, launch: ctx, staggerMs: 1 }).reconcile();
    await svc.openThread(thread.id);
    await until(thread.tmuxWindow, "--resume s1");
    await svc.deleteThread(thread.id, { force: false });
    expect(existsSync(repo)).toBe(true);
  });

  test("terminal tabs are numbered, not all called Terminal", async () => {
    const { thread: a } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "Terminal" });
    const { thread: b } = await svc.createThread({ repoPath: repo, kind: "terminal" });
    expect([a.title, b.title]).toEqual(["Terminal", "Terminal 2"]);
    expect([a.titleSource, b.titleSource]).toEqual(["default", "default"]);
    await svc.deleteThread(a.id, { force: false });
    await svc.deleteThread(b.id, { force: false });
  });

  test("delete preview of a plain shell on main: the shell stops, the main repo stays, no claude is mentioned", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "shell" });
    type(thread.tmuxWindow, "echo ready-$((1+1))");
    await until(thread.tmuxWindow, "ready-2");
    const preview = await svc.previewDeleteThread(thread.id, { force: false });
    expect(preview).toMatchObject({
      closesTab: true,
      mainRepoTouched: false,
      requiresForce: false,
      conversationKept: false,
      worktree: { path: repo, action: "keep", reason: "main_repo" },
      branch: { name: "main", action: "keep", reason: "not_owned" },
    });
    expect(preview.processes.length).toBeGreaterThan(0);
    expect(preview.processes.every((p) => p.what === "shell")).toBe(true);
    const res = await svc.deleteThread(thread.id, { force: false });
    expect(res).toMatchObject({ worktreeRemoved: false, branchDeleted: false, worktree: preview.worktree });
    expect(res.stopped?.every((p) => p.what === "shell")).toBe(true);
    expect(res.keptWorktree).toBeUndefined();
    expect(existsSync(join(repo, "f"))).toBe(true);
  });

  test("the preview says which program has the tab's keyboard, and none at the prompt or for a background job", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "busy" });
    const typedTo = async () =>
      (await svc.previewDeleteThread(thread.id, { force: false })).processes
        .filter((p) => p.foreground)
        .map((p) => p.command);
    type(thread.tmuxWindow, "sleep 60 & echo ready-$((1+1))");
    await until(thread.tmuxWindow, "ready-2");
    expect(await typedTo()).toEqual([]);
    type(thread.tmuxWindow, "sleep 61");
    for (let i = 0; i < 50 && (await typedTo()).length === 0; i++) await Bun.sleep(50);
    expect(await typedTo()).toEqual(["sleep 61"]);
    await svc.deleteThread(thread.id, { force: true });
  });

  test("prompts go to claude only while it is the foreground job; a stale claudeRunning is cleared", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "fg" });
    type(thread.tmuxWindow, "claude");
    await until(thread.tmuxWindow, "fake-claude args:");
    store.updateThread(thread.id, { claudeRunning: true });
    expect(await svc.sendPrompt(thread.id, { text: "hello there" })).toMatchObject({ delivery: "submitted" });
    await until(thread.tmuxWindow, "hello there");

    // claude dies without a SessionEnd (crash): the flag stays set, the shell is in the foreground again.
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${thread.tmuxWindow}`, "C-d");
    const deadline = Date.now() + 5000;
    const fgIsShell = async () =>
      (await tmux.listWindows()).find((w) => w.name === thread.tmuxWindow)?.currentCommand === "zsh";
    while (!(await fgIsShell()) && Date.now() < deadline) await Bun.sleep(25);
    expect(store.getThread(thread.id)?.claudeRunning).toBe(true);
    await expect(svc.sendPrompt(thread.id, { text: "echo PWNED" })).rejects.toThrow(/no claude is running/);
    expect(store.getThread(thread.id)?.claudeRunning).toBeUndefined();
    expect(await screen(thread.tmuxWindow)).not.toContain("PWNED");

    // After a daemon restart, recovery clears a stale flag the same way.
    store.updateThread(thread.id, { claudeRunning: true });
    await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock, launch: ctx, staggerMs: 1 }).reconcile();
    expect(store.getThread(thread.id)?.claudeRunning).toBeUndefined();
    await svc.deleteThread(thread.id, { force: false });
  });

  test("a suspended claude keeps the tab's claude: refused while stopped, accepted again after `fg`", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "susp" });
    type(thread.tmuxWindow, "claude");
    await until(thread.tmuxWindow, "fake-claude args:");
    store.updateThread(thread.id, { claudeRunning: true });
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${thread.tmuxWindow}`, "C-z");
    await untilCommand(thread.tmuxWindow, "zsh");
    await expect(svc.sendPrompt(thread.id, { text: "echo PWNED" })).rejects.toThrow(/not its foreground job/);
    expect(store.getThread(thread.id)?.claudeRunning).toBe(true); // still alive, only stopped
    await createRecovery({ store, tmux, threads: svc, bus, clock: systemClock, launch: ctx, staggerMs: 1 }).reconcile();
    expect(store.getThread(thread.id)?.claudeRunning).toBe(true);
    type(thread.tmuxWindow, "fg");
    const deadline = Date.now() + 5000;
    while ((await paneCommand(thread.tmuxWindow)) === "zsh" && Date.now() < deadline) await Bun.sleep(25);
    // The fake claude does not redraw on SIGCONT: an empty line gives it a fresh `❯ ` prompt.
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${thread.tmuxWindow}`, "Enter");
    await until(thread.tmuxWindow, "fake-claude got:❯");
    expect(await svc.sendPrompt(thread.id, { text: "back again" })).toMatchObject({ delivery: "submitted" });
    await until(thread.tmuxWindow, "fake-claude got: back again");
    expect(await screen(thread.tmuxWindow)).not.toContain("PWNED");
    await svc.deleteThread(thread.id, { force: false });
  });

  test("a prompt goes only to the thread's own claude (the pid its hooks reported), never another one", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "bound" });
    type(thread.tmuxWindow, "claude");
    await until(thread.tmuxWindow, "fake-claude args:");
    store.updateThread(thread.id, { claudeRunning: true, activeSessionId: "s-own" });
    // The hooks of the session's claude reported a pid that is not the one in this tab's foreground.
    const strict = makeSvc(ctx, { claudePids: (sid) => (sid === "s-own" ? [2 ** 30] : []) });
    await expect(strict.sendPrompt(thread.id, { text: "not for you" })).rejects.toThrow(/not its foreground job/);
    expect(await screen(thread.tmuxWindow)).not.toContain("not for you");
    // The reported pid is the foreground claude: delivered.
    const win = (await tmux.listWindows()).find((w) => w.name === thread.tmuxWindow);
    const fgPid = Number(
      spawnSync("ps", ["-o", "tpgid=", "-p", String(win?.panePid)], { encoding: "utf8" }).stdout.trim(),
    );
    const bound = makeSvc(ctx, { claudePids: () => [fgPid] });
    expect(await bound.sendPrompt(thread.id, { text: "for you" })).toMatchObject({ delivery: "submitted" });
    await until(thread.tmuxWindow, "fake-claude got: for you");
    await svc.deleteThread(thread.id, { force: false });
  });

  test("take over into a terminal tab: refused while it is busy; an idle shell is replaced by one that resumes", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "dest" });
    type(thread.tmuxWindow, "echo ready-$((40+3))");
    await until(thread.tmuxWindow, "ready-43");
    // Busy: a program in the foreground.
    type(thread.tmuxWindow, "sleep 600");
    const deadline = Date.now() + 5000;
    while ((await tmux.listWindows()).find((w) => w.name === thread.tmuxWindow)?.currentCommand !== "sleep") {
      if (Date.now() > deadline) throw new Error("sleep did not start");
      await Bun.sleep(25);
    }
    await expect(svc.prepareTakeover(thread.id, "sess-taken")).rejects.toThrow(/busy/);
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${thread.tmuxWindow}`, "C-c");
    const idle = Date.now() + 5000;
    while ((await tmux.listWindows()).find((w) => w.name === thread.tmuxWindow)?.currentCommand !== "zsh") {
      if (Date.now() > idle) throw new Error("shell did not come back");
      await Bun.sleep(25);
    }
    await svc.prepareTakeover(thread.id, "sess-taken");
    // Success only once the resumed claude reported SessionStart for the session.
    const done = svc.resumeAfterTakeover(thread.id, "sess-taken");
    await sessionStartWhenShown(svc, thread.id, "sess-taken");
    await done;
    expect(store.getThread(thread.id)).toMatchObject({ claudeRunning: true, activeSessionId: "sess-taken" });
    await svc.deleteThread(thread.id, { force: false });
  });

  test("take over: a shell that exec'd a program is busy; without SessionStart the resume is not reported done", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "exec" });
    type(thread.tmuxWindow, "echo ready-$((40+4))");
    await until(thread.tmuxWindow, "ready-44");
    // `exec` keeps the shell's pid and process group: the foreground group is the pane's own, but no shell runs.
    type(thread.tmuxWindow, "exec sleep 600");
    await untilCommand(thread.tmuxWindow, "sleep");
    await expect(svc.prepareTakeover(thread.id, "sess-x")).rejects.toThrow(/busy/);
    await svc.deleteThread(thread.id, { force: false });

    const quick = makeSvc(ctx, { takeoverVerifyMs: 600 });
    const { thread: t2 } = await quick.createThread({ repoPath: repo, kind: "terminal", title: "nohook" });
    type(t2.tmuxWindow, "echo ready-$((40+5))");
    await until(t2.tmuxWindow, "ready-45");
    // claude starts but its hooks never report: not verified.
    await expect(quick.resumeAfterTakeover(t2.id, "sess-y")).rejects.toThrow(/did not resume/);
    await quick.deleteThread(t2.id, { force: false });
  });

  test("take over into a tab whose shell has no ccx startup files (dash, fish …) still resumes, then the shell", async () => {
    const dash = makeSvc({ ...ctx, shell: "/bin/dash" });
    const { thread } = await dash.createThread({ repoPath: repo, kind: "terminal", title: "dash" });
    await untilCommand(thread.tmuxWindow, "dash");
    await dash.prepareTakeover(thread.id, "sess-d");
    const done = dash.resumeAfterTakeover(thread.id, "sess-d");
    await sessionStartWhenShown(dash, thread.id, "sess-d");
    await done;
    await until(
      thread.tmuxWindow,
      `fake-claude args: --settings ${join(home, "launch-settings.json")} --resume sess-d`,
    );
    // claude exits: the user's shell takes the tab.
    tmuxRaw(socket, "send-keys", "-t", `=${SESSION}:=${thread.tmuxWindow}`, "C-d");
    await untilCommand(thread.tmuxWindow, "dash");
    await dash.deleteThread(thread.id, { force: false });
  });

  test("reattaching a terminal whose foreground job is `sleep` never restarts the pane", async () => {
    const { thread } = await svc.createThread({ repoPath: repo, kind: "terminal", title: "sleeper" });
    type(thread.tmuxWindow, "echo ready-$((40+2))");
    await until(thread.tmuxWindow, "ready-42");
    type(thread.tmuxWindow, "sleep 600");
    const win = async () => (await tmux.listWindows()).find((w) => w.name === thread.tmuxWindow);
    const deadline = Date.now() + 5000;
    while ((await win())?.currentCommand !== "sleep" && Date.now() < deadline) await Bun.sleep(25);
    const before = await win();
    expect(before?.currentCommand).toBe("sleep");
    await svc.openThread(thread.id); // what a PTY attach from another device does
    await Bun.sleep(200);
    const after = await win();
    expect(after?.panePid).toBe(before?.panePid);
    expect(after?.currentCommand).toBe("sleep");
    await svc.deleteThread(thread.id, { force: false });
  });

  test("production default `claude` (bare name): the shim runs the real claude, not itself", async () => {
    // The real claude is found on the daemon's PATH by name, like CCX_CLAUDE_BIN's default.
    const realDir = join(home, "bare-bin");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(fakeClaudeBin(), join(realDir, "claude"));
    const bare = makeSvc({ ...ctx, claudeBin: "claude", basePath: `${realDir}:/usr/bin:/bin` });
    const { thread } = await bare.createThread({ repoPath: repo, kind: "terminal", title: "bare" });
    type(thread.tmuxWindow, "claude --resume s9");
    await until(thread.tmuxWindow, `fake-claude args: --settings ${join(home, "launch-settings.json")} --resume s9`);
    // Exactly one injection: a shim exec'ing itself would have prepended --settings again.
    expect(await screen(thread.tmuxWindow)).not.toContain("--settings --settings");
    expect((await screen(thread.tmuxWindow)).match(/--mcp-config|--settings/g)?.length).toBe(1);
    await bare.deleteThread(thread.id, { force: false });
  });

  test("session names: never typed into the tab's shell (the transcript gets the name); typed into its idle claude", async () => {
    const titled = makeSvc(ctx, { sessionTitles: { retryMs: 0 }, claudeProbe: { claudesIn: async () => [] } });
    const { thread } = await titled.createThread({ repoPath: repo, kind: "terminal", title: "Terminal" });
    await untilCommand(thread.tmuxWindow, "zsh");
    expect(await screen(thread.tmuxWindow)).not.toContain("--name");
    // The tab's claude quit earlier: its session is the thread's, nothing runs it now (a quiet transcript).
    const path = join(tempDir("term-tx-"), "s-shell.jsonl");
    writeFileSync(path, '{"type":"user","sessionId":"s-shell"}\n');
    const past = new Date(Date.now() - 60_000);
    utimesSync(path, past, past);
    titled.sessionStarted({
      id: "s-shell",
      threadId: thread.id,
      transcriptPath: path,
      cwd: repo,
      startedAt: 1,
      source: "startup",
    });
    titled.updateThread(thread.id, { title: "shell only" });
    await titled.syncSessionTitle(thread.id);
    await Bun.sleep(400);
    expect(await screen(thread.tmuxWindow)).not.toContain("/rename");
    expect(readFileSync(path, "utf8")).toEndWith(sessionTitleLines("s-shell", "shell only"));

    // claude runs in the tab, idle at its prompt: the rename is typed into claude.
    type(thread.tmuxWindow, "claude");
    await until(thread.tmuxWindow, "fake-claude args:");
    store.updateThread(thread.id, { claudeRunning: true });
    titled.updateThread(thread.id, { title: "in claude" });
    await titled.syncSessionTitle(thread.id);
    await until(thread.tmuxWindow, "fake-claude got: /rename in claude");
    titled.dispose();
    await svc.deleteThread(thread.id, { force: false });
  });
});
