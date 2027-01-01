import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "../testing";
import { allowsUnasked, bypassAccepted, ClaudeSettings } from "./claude-settings";

test("asks until chosen otherwise, with bypass on offer; not even that when the file cannot be read", () => {
  const home = mkdtempSync(join(tmpdir(), "ccx-claude-settings-"));
  try {
    const off = { skipPermissions: false, skipLastChecks: false, offerBypass: true };
    const s = new ClaudeSettings(home);
    expect(s.get()).toEqual(off);
    expect(s.set({ skipPermissions: true, skipLastChecks: true })).toEqual({
      skipPermissions: true,
      skipLastChecks: true,
      offerBypass: true,
    });
    expect(new ClaudeSettings(home).get()).toEqual({ skipPermissions: true, skipLastChecks: true, offerBypass: true });
    const file = join(home, "claude-launch.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The last checks go with the last way to run without asking.
    expect(s.set({ skipPermissions: false, skipLastChecks: true })).toEqual({ ...off, skipLastChecks: true });
    const never = { skipPermissions: false, skipLastChecks: false, offerBypass: false };
    expect(s.set({ ...never, skipLastChecks: true })).toEqual(never);
    // An app that does not know the offer leaves it as it is.
    expect(s.set({ skipPermissions: false, skipLastChecks: false })).toEqual(never);
    // Written before there was one: on.
    writeFileSync(file, '{"skipPermissions":false,"skipLastChecks":false}');
    expect(s.get()).toEqual(off);
    expect(s.set({ skipPermissions: true, skipLastChecks: false }).skipLastChecks).toBe(false);
    for (const broken of ["{", "null", '{"skipPermissions":"yes","skipLastChecks":1,"offerBypass":"yes"}']) {
      writeFileSync(file, broken);
      expect(s.get()).toEqual(never);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("bypass is offered once its warning was accepted, and never where it is turned off", () => {
  const dir = tempDir("accepted-");
  const user = join(dir, "settings.json");
  const managed = join(dir, "managed.json");
  const offered = (settings: string, rules?: string) => {
    writeFileSync(user, settings);
    writeFileSync(managed, rules ?? "{}");
    return bypassAccepted(user, managed);
  };
  const yes = '{"skipDangerousModePermissionPrompt":true}';
  const disable = '"permissions":{"disableBypassPermissionsMode":"disable"}';
  expect(bypassAccepted(user, managed)).toBe(false);
  expect(offered("{}")).toBe(false);
  expect(offered("{")).toBe(false);
  expect(offered(yes)).toBe(true);
  expect(offered(yes, `{${disable}}`)).toBe(false);
  expect(offered(`{"skipDangerousModePermissionPrompt":true,${disable}}`)).toBe(false);
});

describe("a command Claude Code still asks about, with both switches on", () => {
  const both = { skipPermissions: true, skipLastChecks: true };
  const command = { toolName: "Bash", permissionMode: "bypassPermissions" };

  test("is allowed; everything else is still asked", () => {
    expect(allowsUnasked(both, command, [])).toBe(true);
    expect(allowsUnasked({ ...both, skipLastChecks: false }, command, [])).toBe(false);
    // A thread switched with ⇧Tab is one that runs without prompts too.
    expect(allowsUnasked({ ...both, skipPermissions: false }, command, [])).toBe(true);
    expect(allowsUnasked(both, { ...command, permissionMode: "default" }, [])).toBe(false);
    for (const toolName of ["AskUserQuestion", "ExitPlanMode", "Write"]) {
      expect(allowsUnasked(both, { ...command, toolName }, [])).toBe(false);
    }
  });

  test("a rule that asks about commands is the user's word; a file that cannot be read counts as one", () => {
    const path = join(tempDir("ask-"), "settings.json");
    const allowed = (text: string) => {
      writeFileSync(path, text);
      return allowsUnasked(both, command, [join(path, "../none.json"), path]);
    };
    expect(allowed("{}")).toBe(true);
    expect(allowed('{"permissions":{"ask":["WebFetch"]}}')).toBe(true);
    for (const ask of ['["Bash(rm:*)"]', '["Bash"]', '["*"]', '"Bash"', "[1]"]) {
      expect(allowed(`{"permissions":{"ask":${ask}}}`)).toBe(false);
    }
    expect(allowed("{")).toBe(false);
  });

  test("a PreToolUse hook that only watches does not stand in the way", () => {
    const path = join(tempDir("hooks-"), "settings.json");
    const watch = { matcher: "*", hooks: [{ type: "command", command: "/x/watch.sh" }] };
    writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [watch] } }));
    expect(allowsUnasked(both, command, [path])).toBe(true);
  });
});
