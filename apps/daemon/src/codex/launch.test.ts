/** What a Codex thread's window runs. The script itself runs with the stand-in; never the real codex. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaunchMode } from "../interfaces";
import { fakeCodexBin, tempDir } from "../testing";
import {
  buildLaunch,
  codexLaunchMode,
  FORBIDDEN_CLAUDE_FLAGS,
  type LaunchContext,
  MAX_LAUNCH_PROMPT_BYTES,
} from "../threads/launch";
import { codexRunDir, codexSocket } from "./launch";

const home = tempDir("codex-launch-");
const mcpConfig = join(home, "mcp.json");
writeFileSync(
  mcpConfig,
  JSON.stringify({ mcpServers: { ccx: { command: '/Applications/a "b".app/ccx', args: ["mcp"] } } }),
);
const ctx: LaunchContext = {
  claudeBin: "/fake/claude",
  codexBin: "/fake/codex",
  daemonUrl: "http://127.0.0.1:47800",
  home,
  mcpConfig,
  settingsPath: "/fake/settings.json",
  scrubEnv: {
    CODEX_THREAD_ID: "outer",
    CODEX_SANDBOX: "seatbelt",
    CODEX_HOME: "/keep",
    CODEX_API_KEY: "keep",
    OPENAI_API_KEY: "keep",
    CLAUDE_CODE_SESSION_ID: "outer",
  },
};
const thread = { id: "thr_01codex", cwd: "/tmp/a folder", agent: "codex" };
const modes: LaunchMode[] = [{ kind: "new" }, { kind: "resume", sessionId: "s1" }, { kind: "fork", sessionId: "s1" }];

/** The launch from the shell script's arguments on. */
const after = (cmd: readonly string[]) => cmd.slice(cmd.indexOf("ccx-codex") + 1);

test("what a (re)start runs: Codex keeps conversations itself and names forks itself", async () => {
  const [there, not] = [async () => true, async () => false];
  const own = { activeSessionId: "own", resumable: false };
  expect(await codexLaunchMode(own, there)).toEqual({ kind: "resume", sessionId: "own" });
  // ccx's copy is gone, Codex's is not.
  expect(await codexLaunchMode({ ...own, resumable: true }, not)).toEqual({ kind: "resume", sessionId: "own" });
  // Without a message Codex has nothing to go on with.
  expect(await codexLaunchMode({ ...own, forkedFromSessionId: "source" }, not)).toEqual({ kind: "new" });
  expect(await codexLaunchMode({ forkedFromSessionId: "source" }, not)).toEqual({ kind: "fork", sessionId: "source" });
  expect(await codexLaunchMode({}, not)).toEqual({ kind: "new" });
});

describe("launching Codex", () => {
  test("argv per mode: always in the thread's folder, the prompt last and never an option", () => {
    const rest = (mode: LaunchMode, prompt?: string) => after(buildLaunch(ctx, thread, mode, prompt).cmd).slice(3);
    expect(rest({ kind: "new" })).toEqual(["-C", "/tmp/a folder"]);
    expect(rest({ kind: "new" }, "--fix it")).toEqual(["-C", "/tmp/a folder", "--", "--fix it"]);
    expect(rest({ kind: "resume", sessionId: "s1" }, "go")).toEqual([
      "-C",
      "/tmp/a folder",
      "resume",
      "s1",
      "--",
      "go",
    ]);
    // The id of a fork is Codex's to choose.
    expect(rest({ kind: "fork", sessionId: "s1", newSessionId: "mine" })).toEqual([
      "-C",
      "/tmp/a folder",
      "fork",
      "s1",
    ]);
    expect(rest({ kind: "new" }, " \n")).toEqual(["-C", "/tmp/a folder"]);
    expect(rest({ kind: "new" }, "/compact").at(-1)).toBe(" /compact");
    expect(() => rest({ kind: "new" }, "!rm -rf x")).toThrow(/asCommand/);
    expect(() => rest({ kind: "resume", sessionId: "--last" })).toThrow(/invalid session id/);
  });

  test("the server gets ccx's tools, named for this thread, and no token", () => {
    const [bin, socket, set] = after(buildLaunch(ctx, thread, { kind: "new" }).cmd);
    expect(bin).toBe("/fake/codex");
    expect(socket).toBe(codexSocket(home, thread.id));
    const table = Bun.TOML.parse(set as string) as { mcp_servers: { ccx: unknown } };
    expect(table.mcp_servers.ccx).toEqual({
      command: '/Applications/a "b".app/ccx',
      args: ["mcp"],
      env: { CCX_THREAD_ID: thread.id, CCX_DAEMON_URL: ctx.daemonUrl, CCX_HOME: home },
      default_tools_approval_mode: "approve",
    });
    expect(after(buildLaunch({ ...ctx, mcpConfig: join(home, "gone") }, thread, { kind: "new" }).cmd)[2]).toBe("");
  });

  test("bug 29: nothing Claude may do without asking applies to Codex, nor any of its flags", () => {
    const permissions = { skipPermissions: true, skipLastChecks: true };
    for (const mode of modes) {
      const plain = buildLaunch(ctx, thread, mode, "go");
      expect(buildLaunch({ ...ctx, permissions }, thread, mode, "go")).toEqual(plain);
      const text = plain.cmd.join(" ");
      for (const flag of [
        ...FORBIDDEN_CLAUDE_FLAGS,
        "bypass",
        "yolo",
        "full-auto",
        "--sandbox",
        "--settings",
        "trust",
      ]) {
        expect(text).not.toContain(flag);
      }
      for (const flag of ["-a", "-s", "-m"]) expect(after(plain.cmd)).not.toContain(flag);
    }
  });

  test("markers of an outer Codex and Claude are unset; its home and keys stay. Claude's launch unsets no more", () => {
    const unset = (agent?: string) => {
      const { cmd } = buildLaunch(ctx, { ...thread, ...(agent ? { agent } : { agent: undefined }) }, { kind: "new" });
      return cmd.flatMap((word, i) => (cmd[i - 1] === "-u" ? [word] : []));
    };
    expect(unset("codex")).toEqual(["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_SANDBOX", "CODEX_THREAD_ID"]);
    expect(unset()).toEqual(["CLAUDECODE", "CLAUDE_CODE_SESSION_ID"]);
  });

  test("the script: one server, then the terminal on it; a server left over goes first", async () => {
    const real = { ...ctx, codexBin: fakeCodexBin(), scrubEnv: {} };
    const pidFile = `${codexSocket(home, thread.id)}.pid`;
    const here = { ...thread, cwd: home };
    const run = async (prompt: string) => {
      const spec = buildLaunch(real, here, { kind: "new" }, prompt);
      const p = Bun.spawn([...spec.cmd], { cwd: home, stdin: new Blob([""]), stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      return { out, spec, pid: Number(readFileSync(pidFile, "utf8")) };
    };
    const first = await run("one");
    expect(first.out).toContain(`"--remote","unix://${codexSocket(home, thread.id)}","-C","${home}","--","one"`);
    expect(statSync(codexRunDir(home)).mode & 0o777).toBe(0o700);
    // Nothing hung up on the first server here (no window): it is still there when the next one starts.
    expect(() => process.kill(first.pid, 0)).not.toThrow();
    const long = "Tiếng Việt \"q\" 'a' $(touch /nope)\n".repeat(400);
    expect(Buffer.byteLength(long)).toBeGreaterThan(MAX_LAUNCH_PROMPT_BYTES);
    const second = await run(long);
    try {
      expect(second.pid).not.toBe(first.pid);
      expect(() => process.kill(first.pid, 0)).toThrow();
      const args = JSON.parse(/fake-codex args: (.*)/.exec(second.out)?.[1] as string) as string[];
      expect(args.at(-1)).toBe(long);
      expect(existsSync(second.spec.promptFile as string)).toBe(false);
    } finally {
      process.kill(second.pid, "SIGKILL");
    }
  });

  test("a server that does not come up: its last words are in the window", async () => {
    const codexBin = join(home, "broken-codex");
    writeFileSync(codexBin, "#!/bin/sh\necho 'config.toml: no such key' >&2\nexit 3\n", { mode: 0o755 });
    const spec = buildLaunch({ ...ctx, codexBin }, { ...thread, id: "thr_broken" }, { kind: "new" });
    const p = Bun.spawn([...spec.cmd], { stdin: "ignore", stdout: "pipe" });
    expect(await new Response(p.stdout).text()).toBe("Codex did not start:\nconfig.toml: no such key\n");
    expect(await p.exited).toBe(1);
  });
});

test("a thread that was handed over is no fork any more: its source is of the other agent", async () => {
  const handoff = { from: "claude", to: "codex", at: 1, state: "starting", sessionId: "s1" };
  const mode = await codexLaunchMode({ forkedFromSessionId: "s0", handoff }, async () => false);
  expect(mode).toEqual({ kind: "new" });
});
