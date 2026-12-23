import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "../testing";
import { allowsUnasked, ClaudeSettings } from "./claude-settings";

test("off until chosen, kept, and off again when the file cannot be read", () => {
  const home = mkdtempSync(join(tmpdir(), "ccx-claude-settings-"));
  try {
    const off = { skipPermissions: false, skipLastChecks: false };
    const s = new ClaudeSettings(home);
    expect(s.get()).toEqual(off);
    expect(s.set({ skipPermissions: true, skipLastChecks: true })).toEqual({
      skipPermissions: true,
      skipLastChecks: true,
    });
    expect(new ClaudeSettings(home).get()).toEqual({ skipPermissions: true, skipLastChecks: true });
    const file = join(home, "claude-launch.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The second one goes with the first.
    expect(s.set({ skipPermissions: false, skipLastChecks: true })).toEqual(off);
    expect(s.set({ skipPermissions: true, skipLastChecks: false }).skipLastChecks).toBe(false);
    for (const broken of ["{", "null", '{"skipPermissions":"yes","skipLastChecks":1}']) {
      writeFileSync(file, broken);
      expect(s.get()).toEqual(off);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("a dangerous rm with both switches on", () => {
  const both = { skipPermissions: true, skipLastChecks: true };
  const rm = { toolName: "Bash", toolInput: { command: "rm -rf build" }, permissionMode: "bypassPermissions" };

  test("is allowed; everything else is still asked", () => {
    expect(allowsUnasked(both, rm, [])).toBe(true);
    expect(allowsUnasked({ ...both, skipLastChecks: false }, rm, [])).toBe(false);
    expect(allowsUnasked(both, { ...rm, permissionMode: "default" }, [])).toBe(false);
    expect(allowsUnasked(both, { ...rm, toolInput: { command: "git push" } }, [])).toBe(false);
    const runs = (command: string) => allowsUnasked(both, { ...rm, toolInput: { command } }, []);
    for (const command of [
      "cd x && rm -rf y",
      "rmdir a",
      "sudo rm a",
      "find . -name x -exec rm {} +",
      "ls | xargs rm",
    ]) {
      expect(runs(command)).toBe(true);
    }
    for (const command of ["docker run --rm img", "git rm a", "./rm.sh", "echo rm", "rm.sh", "npm run rm-cache"]) {
      expect(runs(command)).toBe(false);
    }
    for (const toolName of ["AskUserQuestion", "ExitPlanMode", "Write"]) {
      expect(allowsUnasked(both, { ...rm, toolName }, [])).toBe(false);
    }
  });

  test("a rule that asks about commands is the user's word; a file that cannot be read counts as one", () => {
    const path = join(tempDir("ask-"), "settings.json");
    const allowed = (text: string) => {
      writeFileSync(path, text);
      return allowsUnasked(both, rm, [join(path, "../none.json"), path]);
    };
    expect(allowed("{}")).toBe(true);
    expect(allowed('{"permissions":{"ask":["WebFetch"]}}')).toBe(true);
    for (const ask of ['["Bash(rm:*)"]', '["Bash"]', '["*"]', '"Bash"', "[1]"]) {
      expect(allowed(`{"permissions":{"ask":${ask}}}`)).toBe(false);
    }
    expect(allowed("{")).toBe(false);
  });

  test("a PreToolUse hook of the user's own for Bash may be what asked", () => {
    const path = join(tempDir("hooks-"), "settings.json");
    const allowed = (groups: unknown) => {
      writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: groups } }));
      return allowsUnasked(both, rm, [path]);
    };
    const own = { type: "command", command: "/x/ccx-hook PreToolUse # ccx:managed" };
    const theirs = { type: "command", command: "/x/guard.sh" };
    expect(allowed([{ hooks: [own] }])).toBe(true);
    expect(allowed([{ matcher: "Edit|Write", hooks: [theirs] }])).toBe(true);
    for (const matcher of [undefined, "", "*", "Bash", "Bash|Edit", ".*", "("]) {
      expect(allowed([{ matcher, hooks: [theirs] }])).toBe(false);
    }
    expect(allowed([{ matcher: "Bash", hooks: [own, theirs] }])).toBe(false);
    expect(allowed({})).toBe(false);
  });
});
