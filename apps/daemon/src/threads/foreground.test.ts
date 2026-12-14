import { describe, expect, test } from "bun:test";
import {
  boundClaude,
  foregroundClaudes,
  isClaudeCommand,
  isShellName,
  type PaneSnapshot,
  parseLeader,
  parseTerminalProcesses,
  shellIdle,
  systemPaneInspector,
  terminalClaudes,
} from "./foreground";

/** A zsh tab (pid 100) and what runs on its terminal. */
function snap(tpgid: number, procs: [pid: number, pgid: number, comm: string, args: string][], comm = "zsh") {
  return {
    leader: { pid: 100, pgid: 100, tpgid, comm },
    processes: [[100, 100, comm, `-${comm}`] as const, ...procs].map(([pid, pgid, c, args]) => ({
      pid,
      pgid,
      comm: c,
      args,
    })),
  } satisfies PaneSnapshot;
}

describe("foreground job", () => {
  test("recognises the claude CLI, not commands that merely mention it", () => {
    expect(isClaudeCommand("2.1.346", "claude --resume x")).toBe(true); // native claude: version as its name
    expect(isClaudeCommand("claude", "claude")).toBe(true);
    expect(isClaudeCommand("node", "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js")).toBe(true);
    expect(isClaudeCommand("sh", "/bin/sh /x/fake-claude --settings s")).toBe(true);
    expect(isClaudeCommand("vim", "vim claude.md")).toBe(false);
    expect(isClaudeCommand("zsh", "-zsh")).toBe(false);
    expect(isClaudeCommand("grep", "grep claude notes")).toBe(false);
  });

  test("a prompt binds to the thread's own claude in the foreground; anything ambiguous binds nothing", () => {
    const fg = snap(200, [[200, 200, "2.1.3", "claude"]]);
    expect(boundClaude(fg, [200])).toBe(200);
    expect(boundClaude(fg, undefined)).toBe(200); // no hook report yet: the only foreground claude
    // Another session's claude in the foreground (the thread's own one is pid 300, suspended).
    const other = snap(200, [
      [200, 200, "2.1.3", "claude --resume other"],
      [300, 300, "2.1.3", "claude"],
    ]);
    expect(boundClaude(other, [300])).toBeUndefined();
    expect(foregroundClaudes(other)).toEqual([200]);
    expect(terminalClaudes(other)).toEqual([200, 300]);
    // Two claudes in the foreground group and no hook report: ambiguous.
    expect(
      boundClaude(
        snap(200, [
          [200, 200, "claude", "claude"],
          [201, 200, "claude", "claude"],
        ]),
        undefined,
      ),
    ).toBe(undefined);
    // The shell in the foreground: nothing.
    expect(boundClaude(snap(100, [[300, 300, "claude", "claude"]]), [300])).toBeUndefined();
  });

  test("an idle shell is the pane's own shell with nothing in its foreground; `exec vim` is not idle", () => {
    expect(shellIdle(snap(100, []))).toBe(true);
    expect(shellIdle(snap(200, [[200, 200, "vim", "vim f"]]))).toBe(false); // a job runs
    expect(shellIdle(snap(100, [], "vim"))).toBe(false); // the shell exec'd vim: same pid and group
    // /bin/sh running claude without job control (the resume wrapper): claude shares the shell's group.
    expect(shellIdle(snap(100, [[101, 100, "claude", "claude --resume s"]], "sh"))).toBe(false);
    expect(isShellName("-zsh")).toBe(true);
    expect(isShellName("fish")).toBe(true);
    expect(isShellName("2.1.3")).toBe(false);
  });

  test("ps output parsing", () => {
    expect(parseLeader("  4242  4242  4250 ttys003  zsh            \n")).toEqual({
      pid: 4242,
      pgid: 4242,
      tpgid: 4250,
      tty: "ttys003",
      comm: "zsh",
    });
    expect(parseLeader("")).toBeUndefined();
    expect(parseTerminalProcesses(" 4242 4242 zsh   -zsh\n 4250 4250 2.1.3 claude --resume a b\n")).toEqual([
      { pid: 4242, pgid: 4242, comm: "zsh", args: "-zsh" },
      { pid: 4250, pgid: 4250, comm: "2.1.3", args: "claude --resume a b" },
    ]);
  });

  test("the ps inspector refuses nonsense pids instead of guessing", async () => {
    expect(await systemPaneInspector(-1)).toBeUndefined();
    expect(await systemPaneInspector(2 ** 30)).toBeUndefined();
  });
});
