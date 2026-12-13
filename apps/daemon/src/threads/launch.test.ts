import { describe, expect, test } from "bun:test";
import { buildLaunch, dormantCommand, launchArgs, MAX_LAUNCH_PROMPT_BYTES } from "./launch";

const ctx = { claudeBin: "/fake/claude", daemonUrl: "http://127.0.0.1:47800", home: "/tmp/ccx" };
const thread = { id: "thr_01abc", worktreePath: "/tmp/wt/thr_01abc" };

describe("launch", () => {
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

  test("initial prompt drops control characters (NUL cannot pass argv, ESC is never useful)", () => {
    expect(launchArgs("claude", { kind: "new" }, "a\x00b\x1b[2J\nc")).toEqual(["claude", "ab[2J\nc"]);
    expect(launchArgs("claude", { kind: "new" }, "\x00\x1b")).toEqual(["claude"]);
  });

  test("dormant command never splices the thread id into the script", () => {
    const cmd = dormantCommand("thr_x");
    expect(cmd.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(cmd[2]).not.toContain("thr_x");
    expect(cmd.at(-1)).toBe("thr_x");
  });

  test("buildLaunch runs in the worktree with the ccx env and no token", () => {
    const spec = buildLaunch(ctx, thread, { kind: "new" });
    expect(spec.cwd).toBe(thread.worktreePath);
    expect(spec.cmd).toEqual(["/fake/claude"]);
    expect(spec.env).toEqual({
      CCX_THREAD_ID: "thr_01abc",
      CCX_DAEMON_URL: "http://127.0.0.1:47800",
      CCX_HOME: "/tmp/ccx",
    });
    expect(JSON.stringify(spec.env)).not.toMatch(/TOKEN/i);
  });
});
