import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSettings } from "./claude-settings";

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
