import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PORT } from "@ccx/protocol";
import { tempDir } from "../testing";
import { envFlag, loadConfig, parsePort, resolvePaths, TMUX_SESSION } from ".";

const noTailscale = { tailscale: false };

describe("config", () => {
  test("test preload isolates CCX_HOME, HOME, tmux socket and claude bin", () => {
    const root = process.env.CCX_TEST_ROOT ?? "";
    expect(root).not.toBe("");
    expect(process.env.CCX_HOME?.startsWith(root)).toBe(true);
    expect(process.env.HOME?.startsWith(root)).toBe(true);
    expect(process.env.CCX_TMUX_SOCKET).toBe(`ccx-test-${process.pid}`);
    expect(process.env.CCX_CLAUDE_BIN).toEndWith("fake-claude");
  });

  test("resolvePaths derives everything from CCX_HOME", () => {
    const p = resolvePaths({ CCX_HOME: "/x/ccx" });
    expect(p).toEqual({
      home: "/x/ccx",
      tokenPath: "/x/ccx/token",
      dbPath: "/x/ccx/ccx.db",
      exportsDir: "/x/ccx/exports",
      logsDir: "/x/ccx/logs",
    });
  });

  test("resolvePaths defaults to $HOME/.ccx", () => {
    expect(resolvePaths({ HOME: "/home/u" }).home).toBe("/home/u/.ccx");
  });

  test("parsePort defaults to 47800 and validates", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(DEFAULT_PORT).toBe(47800);
    expect(parsePort("8080")).toBe(8080);
    for (const bad of ["0", "65536", "-1", "80.5", "abc", " 80"]) expect(() => parsePort(bad)).toThrow(/CCX_PORT/);
  });

  test("loadConfig creates home (0700) and token (0600) and applies env overrides", async () => {
    const home = join(tempDir(), "ccx");
    const cfg = await loadConfig({
      env: { CCX_HOME: home, CCX_PORT: "47999", CCX_TMUX_SOCKET: "ccx-test-x", CCX_CLAUDE_BIN: "/bin/fake" },
      bind: noTailscale,
    });
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(cfg.tokenPath).mode & 0o777).toBe(0o600);
    expect(cfg.port).toBe(47999);
    expect(cfg.daemonUrl).toBe("http://127.0.0.1:47999");
    expect(cfg.bindAddresses).toEqual(["127.0.0.1"]);
    expect(cfg.tmux).toEqual({ socket: "ccx-test-x", sessionName: TMUX_SESSION });
    expect(cfg.claudeBin).toBe("/bin/fake");
    expect((await loadConfig({ env: { CCX_HOME: home }, bind: noTailscale })).token).toBe(cfg.token);
  });

  test("loadConfig production defaults: default tmux server, session ccx, real claude", async () => {
    const cfg = await loadConfig({ env: { CCX_HOME: join(tempDir(), "ccx") }, bind: noTailscale });
    expect(cfg.tmux.socket).toBeUndefined();
    expect(cfg.tmux.sessionName).toBe("ccx");
    expect(cfg.claudeBin).toBe("claude");
    expect(cfg.port).toBe(DEFAULT_PORT);
    expect(cfg.worktreeRoot).toBeUndefined();
    expect(cfg.syncSessionTitle).toBe(true);
  });

  test("CCX_SYNC_SESSION_TITLE turns session-name sync off", async () => {
    const env = { CCX_HOME: join(tempDir(), "ccx") };
    for (const off of ["0", "false", "OFF", "no"]) {
      expect(
        (await loadConfig({ env: { ...env, CCX_SYNC_SESSION_TITLE: off }, bind: noTailscale })).syncSessionTitle,
      ).toBe(false);
    }
    expect(envFlag("1", false)).toBe(true);
    expect(envFlag(" ", true)).toBe(true);
    expect(envFlag(undefined, false)).toBe(false);
  });

  test("CCX_WORKTREE_ROOT must be absolute", async () => {
    const env = { CCX_HOME: join(tempDir(), "ccx") };
    const cfg = await loadConfig({ env: { ...env, CCX_WORKTREE_ROOT: "/wt" }, bind: noTailscale });
    expect(cfg.worktreeRoot).toBe("/wt");
    await expect(loadConfig({ env: { ...env, CCX_WORKTREE_ROOT: "wt" }, bind: noTailscale })).rejects.toThrow(
      /absolute/,
    );
  });

  test("C8: an existing CCX_HOME with a loose mode is tightened to 0700", async () => {
    const home = join(tempDir(), "loose");
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    await loadConfig({ env: { CCX_HOME: home }, bind: noTailscale });
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  test("CCX_TAILSCALE=off disables detection", async () => {
    const cfg = await loadConfig({
      env: { CCX_HOME: join(tempDir(), "ccx"), CCX_TAILSCALE: "off" },
      bind: { interfaces: () => ({ utun9: [] }), cli: async () => "100.64.0.1" },
    });
    expect(cfg.bindAddresses).toEqual(["127.0.0.1"]);
  });
});
