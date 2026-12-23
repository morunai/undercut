import { describe, expect, test } from "bun:test";
import { LAUNCH_HOOKS_ENV } from "@ccx/protocol";
import type { LaunchMode } from "../interfaces";
import {
  buildLaunch,
  dormantCommand,
  FORBIDDEN_CLAUDE_FLAGS,
  launchArgs,
  MAX_LAUNCH_PROMPT_BYTES,
  wrapLaunchCommand,
} from "./launch";

const ctx = {
  claudeBin: "/fake/claude",
  daemonUrl: "http://127.0.0.1:47800",
  home: "/tmp/ccx",
  scrubEnv: { CLAUDE_CODE_ENTRYPOINT: "cli", ORCA_SOCKET: "/x", CLAUDE_CONFIG_DIR: "/keep", PATH: "/bin" },
};
const thread = { id: "thr_01abc", worktreePath: "/tmp/wt/thr_01abc" };

describe("launch", () => {
  test("hooks for managed threads: --settings + the stand-down marker for a global install", () => {
    const spec = buildLaunch(
      { ...ctx, settingsPath: "/tmp/ccx/launch-settings.json", mcpConfig: "/tmp/ccx/mcp.json" },
      thread,
      {
        kind: "resume",
        sessionId: "s1",
      },
    );
    expect(spec.env).toEqual({
      CCX_THREAD_ID: thread.id,
      CCX_DAEMON_URL: ctx.daemonUrl,
      CCX_HOME: ctx.home,
      COLORTERM: "truecolor",
      CLAUDE_CODE_TMUX_TRUECOLOR: "1",
      [LAUNCH_HOOKS_ENV]: "1",
    });
    const at = spec.cmd.indexOf("/fake/claude");
    expect(spec.cmd.slice(at)).toEqual([
      "/fake/claude",
      "--mcp-config",
      "/tmp/ccx/mcp.json",
      "--settings",
      "/tmp/ccx/launch-settings.json",
      "--resume",
      "s1",
    ]);
    expect(spec.cmd).toContain(`${LAUNCH_HOOKS_ENV}=1`);
    // Without the file there is no marker: a global install keeps reporting.
    expect(buildLaunch(ctx, thread, { kind: "new" }).env[LAUNCH_HOOKS_ENV]).toBeUndefined();
  });

  test("argv per mode", () => {
    expect(launchArgs("claude", { kind: "new" })).toEqual(["claude"]);
    expect(launchArgs("claude", { kind: "resume", sessionId: "s1" })).toEqual(["claude", "--resume", "s1"]);
    expect(launchArgs("claude", { kind: "fork", sessionId: "s1" })).toEqual([
      "claude",
      "--resume",
      "s1",
      "--fork-session",
    ]);
  });

  test("D4: an app/MCP fork preassigns its session id", () => {
    expect(launchArgs("claude", { kind: "fork", sessionId: "s1", newSessionId: "x-1" })).toEqual([
      "claude",
      "--resume",
      "s1",
      "--fork-session",
      "--session-id",
      "x-1",
    ]);
    expect(() => launchArgs("claude", { kind: "resume", sessionId: "--evil" })).toThrow(/invalid session id/);
    expect(() => launchArgs("claude", { kind: "fork", sessionId: "s", newSessionId: "a b" })).toThrow(/invalid/);
  });

  test("session name: one --name=<name> word, single line, before the prompt", () => {
    expect(launchArgs("claude", { kind: "resume", sessionId: "s1" }, "go", { name: "-fix\ncart\u001b" })).toEqual([
      "claude",
      "--resume",
      "s1",
      "--name=-fix cart",
      "go",
    ]);
    expect(launchArgs("claude", { kind: "new" }, undefined, { name: " \n " })).toEqual(["claude"]);
  });

  test("D33: --mcp-config comes from the launch context", () => {
    expect(launchArgs("claude", { kind: "resume", sessionId: "s1" }, undefined, { mcpConfig: "/m.json" })).toEqual([
      "claude",
      "--mcp-config",
      "/m.json",
      "--resume",
      "s1",
    ]);
    const spec = buildLaunch({ ...ctx, mcpConfig: '{"mcpServers":{}}' }, thread, { kind: "new" });
    expect(spec.cmd.slice(-3)).toEqual(["/fake/claude", "--mcp-config", '{"mcpServers":{}}']);
  });

  test("initial prompt is claude's positional argument, guarded against option parsing", () => {
    expect(launchArgs("claude", { kind: "new" }, "fix it")).toEqual(["claude", "fix it"]);
    expect(launchArgs("claude", { kind: "new" }, "")).toEqual(["claude"]);
    expect(launchArgs("claude", { kind: "fork", sessionId: "s1" }, "--help me")).toEqual([
      "claude",
      "--resume",
      "s1",
      "--fork-session",
      "--",
      "--help me",
    ]);
    expect(() => launchArgs("claude", { kind: "new" }, "x".repeat(MAX_LAUNCH_PROMPT_BYTES + 1))).toThrow(/exceeds/);
  });

  test("Q10: leading / gets a space, leading ! needs asCommand", () => {
    expect(launchArgs("claude", { kind: "new" }, "/compact")).toEqual(["claude", " /compact"]);
    expect(launchArgs("claude", { kind: "new" }, "/compact", { asCommand: true })).toEqual(["claude", "/compact"]);
    expect(() => launchArgs("claude", { kind: "new" }, "!rm -rf x")).toThrow(/asCommand/);
    expect(launchArgs("claude", { kind: "new" }, "!ls", { asCommand: true })).toEqual(["claude", "!ls"]);
  });

  test("initial prompt drops control and bidi characters (C22)", () => {
    expect(launchArgs("claude", { kind: "new" }, "a\x00b\x1b[2J\nc")).toEqual(["claude", "ab[2J\nc"]);
    expect(launchArgs("claude", { kind: "new" }, "\x00\x1b")).toEqual(["claude"]);
    expect(launchArgs("claude", { kind: "new" }, "ok‮gnp.exe")).toEqual(["claude", "okgnp.exe"]);
  });

  test("dormant command never splices the thread id into the script", () => {
    const cmd = dormantCommand("thr_x");
    expect(cmd.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(cmd[2]).not.toContain("thr_x");
    expect(cmd.at(-1)).toBe("thr_x");
  });

  test("D27: the pane command is `env -u <scrubbed> CCX_*=… claude`, in the worktree, never the token", () => {
    const spec = buildLaunch(ctx, thread, { kind: "new" });
    expect(spec.cwd).toBe(thread.worktreePath);
    expect(spec.env).toEqual({
      CCX_THREAD_ID: "thr_01abc",
      CCX_DAEMON_URL: "http://127.0.0.1:47800",
      CCX_HOME: "/tmp/ccx",
      COLORTERM: "truecolor",
      CLAUDE_CODE_TMUX_TRUECOLOR: "1",
    });
    expect(spec.cmd).toEqual([
      "/usr/bin/env",
      ...["-u", "CLAUDECODE", "-u", "CLAUDE_CODE_ENTRYPOINT", "-u", "ORCA_SOCKET"],
      "CCX_THREAD_ID=thr_01abc",
      "CCX_DAEMON_URL=http://127.0.0.1:47800",
      "CCX_HOME=/tmp/ccx",
      "COLORTERM=truecolor",
      "CLAUDE_CODE_TMUX_TRUECOLOR=1",
      "/fake/claude",
    ]);
    expect(JSON.stringify(spec)).not.toMatch(/TOKEN/i);
    expect(spec.cmd).not.toContain("CLAUDE_CONFIG_DIR"); // the user's own config is kept
  });

  test("C28: never bypass or mode flags, whatever the mode", () => {
    for (const mode of [
      { kind: "new" } as const,
      { kind: "resume", sessionId: "s" } as const,
      { kind: "fork", sessionId: "s", newSessionId: "n" } as const,
    ]) {
      const cmd = buildLaunch(ctx, thread, mode, "go").cmd;
      for (const flag of FORBIDDEN_CLAUDE_FLAGS) expect(cmd).not.toContain(flag);
    }
  });

  test("permission prompts are skipped only as the user's setting says", () => {
    const words = (skipPermissions: boolean, skipLastChecks: boolean, mode: LaunchMode = { kind: "new" }) =>
      buildLaunch({ ...ctx, permissions: { skipPermissions, skipLastChecks } }, thread, mode, "go").cmd;
    const env = "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1";
    for (const mode of [{ kind: "new" } as const, { kind: "resume", sessionId: "s" } as const]) {
      const cmd = words(true, true, mode);
      expect(cmd.indexOf("--dangerously-skip-permissions")).toBe(cmd.indexOf("/fake/claude") + 1);
      expect(cmd.indexOf(env)).toBeLessThan(cmd.indexOf("/fake/claude"));
      expect(cmd).toContain(env);
    }
    expect(words(true, false)).not.toContain(env);
    expect(words(false, true)).toEqual(buildLaunch(ctx, thread, { kind: "new" }, "go").cmd);
  });

  test("a claude path containing '=' is refused (env would read it as an assignment)", () => {
    expect(() => wrapLaunchCommand(ctx, {}, ["/opt/a=b/claude"])).toThrow(/=/);
  });
});
