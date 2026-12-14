import { describe, expect, test } from "bun:test";
import { isClaudeCommand, systemForegroundProbe } from "./foreground";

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

  test("the ps probe: this test process's terminal is not claude's; nonsense pids are refused", async () => {
    expect(await systemForegroundProbe(-1)).toBe(false);
    expect(await systemForegroundProbe(2 ** 30)).toBe(false);
  });
});
