/** Outside-session integration: ccx's hooks in Claude Code's user settings, only on request, reversible. Temp HOME. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { ensureMcpConfig } from "./installer";
import { OutsideSessions } from "./outside";

test("off by default; enabling adds ccx's hooks next to the user's own (backup first); disabling restores", async () => {
  const home = tempDir("outside-home-");
  const ccxHome = join(tempDir("outside-ccx-"), "ccx");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const settings = join(home, ".claude", "settings.json");
  const mine = {
    hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/my-own-hook" }] }] },
    theme: "dark",
  };
  writeFileSync(settings, `${JSON.stringify(mine, null, 2)}\n`);
  const outside = new OutsideSessions({ home, ccxHome, env: {} });

  const before = await outside.get();
  expect(before).toMatchObject({ enabled: false, partial: false, settingsPath: settings });
  expect(before.changes.some((c) => c.description.startsWith("hook SessionStart") && c.action === "add")).toBe(true);
  expect(readFileSync(settings, "utf8")).toBe(`${JSON.stringify(mine, null, 2)}\n`); // GET changed nothing

  const on = await outside.set(true);
  expect(on.enabled).toBe(true);
  expect(on.changes.length).toBeGreaterThan(0);
  expect(on.backupPath && existsSync(on.backupPath)).toBe(true);
  const written = JSON.parse(readFileSync(settings, "utf8"));
  expect(JSON.stringify(written.hooks.SessionStart)).toContain(join(ccxHome, "hooks"));
  expect(JSON.stringify(written.hooks.Stop)).toContain("/usr/local/bin/my-own-hook");
  expect(written.theme).toBe("dark");
  expect(existsSync(join(ccxHome, "hooks", "ccx-hook"))).toBe(true);

  const now = await outside.get();
  expect(now.enabled).toBe(true);
  expect(now.changes.every((c) => c.action === "remove" || c.action === "update")).toBe(true);
  expect((await outside.set(true)).changes).toEqual([]); // idempotent

  const off = await outside.set(false);
  expect(off.enabled).toBe(false);
  const restored = JSON.parse(readFileSync(settings, "utf8"));
  expect(JSON.stringify(restored)).not.toContain("ccx-hook");
  expect(JSON.stringify(restored.hooks.Stop)).toContain("/usr/local/bin/my-own-hook");
  expect(restored.theme).toBe("dark");
});

test("turning it on and off never removes the MCP config the daemon passes to every claude it starts", async () => {
  const home = tempDir("outside-home3-");
  const ccxHome = join(tempDir("outside-ccx3-"), "ccx");
  const mcp = ensureMcpConfig(ccxHome);
  const outside = new OutsideSessions({ home, ccxHome, env: {} });
  await outside.set(true);
  const off = await outside.set(false);
  expect(existsSync(mcp)).toBe(true);
  expect(off.changes.some((c) => c.path === mcp)).toBe(false);
});

test("a missing settings file is created on enable and reported", async () => {
  const home = tempDir("outside-home2-");
  const outside = new OutsideSessions({ home, ccxHome: join(tempDir("outside-ccx2-"), "ccx"), env: {} });
  expect((await outside.get()).enabled).toBe(false);
  expect((await outside.set(true)).enabled).toBe(true);
  expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
});
