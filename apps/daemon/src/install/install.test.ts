import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HOOK_REGISTRATIONS, type PermissionHookOutput } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Installer } from "../interfaces";
import { tempDir } from "../testing";
import {
  type CcxInstallOptions,
  defaultHookBins,
  ensureLaunchSettings,
  ensureMcpConfig,
  mcpConfigPath,
  renderMcpConfig,
  SettingsInstaller,
} from ".";

const REPO = resolve(import.meta.dir, "..", "..", "..", "..");
const MCP_ENTRY = join(REPO, "packages", "mcp", "src", "index.ts");
const ORIGINAL = `${JSON.stringify(
  {
    model: "opus",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop" }] }] },
    statusLine: { type: "command", command: "echo mine", padding: 1 },
  },
  null,
  2,
)}\n`;

function setup(content: string | null = ORIGINAL): CcxInstallOptions & { settingsPath: string; claudeMdPath: string } {
  const home = tempDir("install-");
  const settingsPath = join(home, ".claude", "settings.json");
  if (content !== null) {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsPath, content);
  }
  return {
    home,
    ccxHome: join(home, ".ccx"),
    settingsPath,
    claudeMdPath: join(home, ".claude", "CLAUDE.md"),
    ...defaultHookBins(),
    shell: "/bin/sh",
  };
}

const read = (p: string) => readFileSync(p, "utf8");
const installer = new SettingsInstaller() satisfies Installer;
const servers: { stop: (force?: boolean) => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

describe("SettingsInstaller", () => {
  test("dry run reports every hook as add and writes nothing", async () => {
    const opts = setup();
    const report = await installer.install({ ...opts, dryRun: true });
    expect(read(opts.settingsPath)).toBe(ORIGINAL);
    expect(existsSync(opts.ccxHome)).toBe(false);
    const hooks = report.changes.filter((c) => c.description.startsWith("hook "));
    expect(hooks.map((c) => c.description.split(" ")[1])).toEqual(HOOK_REGISTRATIONS.map((r) => r.event));
    expect(hooks.every((c) => c.action === "add" && c.path === opts.settingsPath)).toBe(true);
    expect(report.changes.map((c) => c.description)).toContain("hook PermissionRequest (matcher *, timeout 600)");
    expect(report.changes.map((c) => c.description)).toContain("hook PreToolUse (matcher Agent|Task|Bash, timeout 5)");
    expect(report.changes.find((c) => c.path === mcpConfigPath(opts.ccxHome))?.action).toBe("add");
    expect(report.changes.find((c) => c.path === opts.claudeMdPath)?.action).toBe("add");
    expect(report.backupPath).toBeUndefined();
  });

  test("status() is a dry run of install", async () => {
    const opts = setup();
    const report = await installer.status(opts);
    expect(read(opts.settingsPath)).toBe(ORIGINAL);
    expect(report.changes.some((c) => c.action === "add")).toBe(true);
  });

  test("install writes hooks, statusline wrapper, CLAUDE.md line and mcp.json; idempotent; uninstall restores", async () => {
    const opts = setup();
    const report = await installer.install(opts);
    expect(report.backupPath).toStartWith(`${opts.settingsPath}.ccx-backup-`);
    expect(read(report.backupPath as string)).toBe(ORIGINAL);

    const s = JSON.parse(read(opts.settingsPath));
    expect(Object.keys(s.hooks).sort()).toEqual(HOOK_REGISTRATIONS.map((r) => r.event).sort());
    expect(s.hooks.Stop[0]).toEqual({ hooks: [{ type: "command", command: "echo user-stop" }] }); // user's first
    expect(s.hooks.Stop).toHaveLength(2);
    expect(s.hooks.PermissionRequest[0].matcher).toBe("*");
    expect(s.hooks.PermissionRequest[0].hooks[0].timeout).toBe(600);
    expect(s.hooks.PreToolUse[0].matcher).toBe("Agent|Task|Bash");
    expect(s.statusLine.command).toContain("ccx-statusline");
    expect(s.statusLine.padding).toBe(1);
    expect(read(opts.claudeMdPath)).toContain("If the `rename_thread` tool is available");

    const mcp = JSON.parse(read(mcpConfigPath(opts.ccxHome)));
    expect(mcp.mcpServers.ccx.command).toBe(process.execPath);
    expect(mcp.mcpServers.ccx.args.at(-1)).toBe(MCP_ENTRY);
    expect(statSync(mcpConfigPath(opts.ccxHome)).mode & 0o777).toBe(0o600);
    expect(statSync(opts.ccxHome).mode & 0o777).toBe(0o700);

    const again = await installer.install(opts);
    expect(again.diff).toBe("");
    expect(again.changes.every((c) => c.action === "unchanged")).toBe(true);

    const un = await installer.uninstall(opts);
    expect(un.changes.filter((c) => c.description.startsWith("hook ")).every((c) => c.action === "remove")).toBe(true);
    expect(read(opts.settingsPath)).toBe(ORIGINAL);
    expect(existsSync(mcpConfigPath(opts.ccxHome))).toBe(false);
    expect(existsSync(opts.claudeMdPath)).toBe(false);
    expect((await installer.uninstall(opts)).diff).toBe("");
  });

  test("never writes permission mode, MCP allow rules, trust flags or ~/.claude.json (Q9, Q12, Q13, C28)", async () => {
    const opts = setup(null);
    await installer.install(opts);
    const text = read(opts.settingsPath);
    for (const banned of ["defaultMode", "permissions", "mcp__ccx", "mcpServers", "bypassPermissions", "Trust"]) {
      expect(text).not.toContain(banned);
    }
    expect(existsSync(join(opts.home, ".claude.json"))).toBe(false);
    expect(readdirSync(opts.home).sort()).toEqual([".ccx", ".claude"]);
  });

  test("harden is opt-in and reversible", async () => {
    const opts = setup();
    await installer.install({ ...opts, harden: true });
    expect(JSON.parse(read(opts.settingsPath)).permissions.deny).toEqual([
      `Read(/${opts.ccxHome}/**)`,
      `Edit(/${opts.ccxHome}/**)`,
    ]);
    await installer.uninstall(opts);
    expect(read(opts.settingsPath)).toBe(ORIGINAL);
  });

  test("statusline: false and mcp: false leave those alone", async () => {
    const opts = setup();
    await installer.install({ ...opts, statusline: false, mcp: false });
    expect(JSON.parse(read(opts.settingsPath)).statusLine.command).toBe("echo mine");
    expect(existsSync(mcpConfigPath(opts.ccxHome))).toBe(false);
  });

  test("hook scripts must live together in one directory", async () => {
    const opts = setup();
    await expect(installer.install({ ...opts, statuslineBin: "/elsewhere/ccx-statusline" })).rejects.toBeInstanceOf(
      CcxError,
    );
    await expect(
      installer.install({ ...opts, hookBin: "/x/other-hook", statuslineBin: "/x/ccx-statusline" }),
    ).rejects.toThrow(/ccx-hook and ccx-statusline/);
  });

  test("malformed settings: conflict error, nothing written", async () => {
    const opts = setup("{ nope");
    await expect(installer.install(opts)).rejects.toMatchObject({ code: "conflict" });
    expect(read(opts.settingsPath)).toBe("{ nope");
  });
});

describe("installed commands run end to end", () => {
  test("the PermissionRequest command long-polls the daemon and prints its decision verbatim", async () => {
    const opts = setup(null);
    await installer.install(opts);
    mkdirSync(opts.ccxHome, { recursive: true });
    writeFileSync(join(opts.ccxHome, "token"), "tok_0123456789abcdef0123456789abcdef", { mode: 0o600 });
    const decision: PermissionHookOutput = {
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } },
    };
    let seen: { path: string; thread: string | null } | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen = { path: new URL(req.url).pathname, thread: req.headers.get("x-ccx-thread-id") };
        await Bun.sleep(700); // longer than the 0.5 s budget of the other hooks
        return Response.json(decision);
      },
    });
    servers.push(server);
    const command = JSON.parse(read(opts.settingsPath)).hooks.PermissionRequest[0].hooks[0].command as string;
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: opts.home,
      CCX_DAEMON_URL: `http://127.0.0.1:${server.port}`,
      CCX_THREAD_ID: "thr_e2e",
    };
    const proc = Bun.spawn(["/bin/sh", "-c", command], { stdin: new TextEncoder().encode("{}"), stdout: "pipe", env });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(decision);
    expect(seen).toEqual({ path: "/v1/hooks/PermissionRequest", thread: "thr_e2e" });

    // Without CCX_THREAD_ID (a session ccx did not launch): no request, no output (Q6).
    seen = undefined;
    const bare = Bun.spawn(["/bin/sh", "-c", command], {
      stdin: new TextEncoder().encode("{}"),
      stdout: "pipe",
      env: { ...env, CCX_THREAD_ID: "" },
    });
    expect(await new Response(bare.stdout).text()).toBe("");
    expect(await bare.exited).toBe(0);
    expect(seen).toBeUndefined();
  });
});

describe("ensureMcpConfig (for the launcher's --mcp-config)", () => {
  test("creates $CCX_HOME/mcp.json 0600, rewrites it only when outdated", () => {
    const ccxHome = join(tempDir("mcp-"), "ccx");
    const spec = { bun: "/opt/homebrew/bin/bun", entry: "/repo/packages/mcp/src/index.ts" };
    const path = ensureMcpConfig(ccxHome, spec);
    expect(path).toBe(join(ccxHome, "mcp.json"));
    expect(read(path)).toBe(renderMcpConfig(spec));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const mtime = statSync(path).mtimeMs;
    ensureMcpConfig(ccxHome, spec);
    expect(statSync(path).mtimeMs).toBe(mtime);
    ensureMcpConfig(ccxHome, { ...spec, bun: "/usr/local/bin/bun" });
    expect(JSON.parse(read(path)).mcpServers.ccx.command).toBe("/usr/local/bin/bun");
  });

  test("default spec: this bun + packages/mcp/src/index.ts, isolated from the repo's bunfig/.env", () => {
    const path = ensureMcpConfig(join(tempDir("mcp-"), "ccx"));
    const server = JSON.parse(read(path)).mcpServers.ccx;
    expect(server).toEqual({
      command: process.execPath,
      args: [`--cwd=${join(REPO, "packages", "mcp")}`, "--no-env-file", "run", MCP_ENTRY],
    });
    expect(existsSync(MCP_ENTRY)).toBe(true);
    expect(JSON.stringify(server)).not.toMatch(/token|CCX_/i);
  });
});

describe("ensureLaunchSettings: live text", () => {
  test("only for a claude known to have the hook; a restart keeps what the last run found out", () => {
    const ccxHome = join(tempDir("live-"), "ccx");
    const write = (claudeVersion?: string) => {
      const path = ensureLaunchSettings(ccxHome, {
        binDir: "/bin-dir",
        shell: null,
        userSettingsPath: join(ccxHome, "none.json"),
        ...(claudeVersion ? { claudeVersion } : {}),
      });
      return "MessageDisplay" in JSON.parse(readFileSync(path, "utf8")).hooks;
    };
    expect(write()).toBe(false);
    expect(write("2.1.99")).toBe(false);
    expect(write("2.1.152")).toBe(true);
    expect(write()).toBe(true);
    expect(write("2.1.151")).toBe(false);
    expect(write()).toBe(false);
  });
});

describe("ensureLaunchSettings: the statusline relay runs the user's own statusLine", () => {
  const binDir = "/opt/ccx/hooks";

  test("copies the user's command for the relay and puts the relay in --settings, refreshed on change", () => {
    const dir = tempDir("launch-");
    const ccxHome = join(dir, "ccx");
    const userSettingsPath = join(dir, "settings.json");
    writeFileSync(
      userSettingsPath,
      JSON.stringify({ statusLine: { type: "command", command: "echo mine", padding: 1 } }),
    );
    const path = ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    const settings = JSON.parse(read(path));
    expect(settings.statusLine).toEqual({
      type: "command",
      command: `[ ! -r ${binDir}/ccx-statusline ] || exec ${binDir}/ccx-statusline --ccx-launch`,
      padding: 1,
    });
    expect(Object.keys(settings.hooks).length).toBeGreaterThan(0);
    expect(read(join(ccxHome, "launch-statusline.cmd"))).toBe("echo mine\n");
    expect(statSync(join(ccxHome, "launch-statusline.cmd")).mode & 0o777).toBe(0o600);

    // The user changes their statusline: the next launch runs the new one.
    writeFileSync(userSettingsPath, JSON.stringify({ statusLine: { type: "command", command: "echo new" } }));
    ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    expect(read(join(ccxHome, "launch-statusline.cmd"))).toBe("echo new\n");
    expect(JSON.parse(read(path)).statusLine.padding).toBeUndefined();
  });

  test("no settings file or no statusLine: relay only, prints nothing; `ccx install` wrapper: left to it", () => {
    const dir = tempDir("launch-");
    const ccxHome = join(dir, "ccx");
    const userSettingsPath = join(dir, "settings.json");
    const path = ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    expect(JSON.parse(read(path)).statusLine.command).toBe(
      `[ ! -r ${binDir}/ccx-statusline ] || exec ${binDir}/ccx-statusline --ccx-launch`,
    );
    expect(read(join(ccxHome, "launch-statusline.cmd"))).toBe("");

    writeFileSync(
      userSettingsPath,
      JSON.stringify({ statusLine: { type: "command", command: "/x/ccx-statusline # ccx:managed" } }),
    );
    ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    expect(JSON.parse(read(path)).statusLine).toBeUndefined();
  });

  test("after `ccx install`, claudes launched before it keep the user's statusline (the stashed original)", () => {
    const dir = tempDir("launch-");
    const ccxHome = join(dir, "ccx");
    const userSettingsPath = join(dir, "settings.json");
    writeFileSync(userSettingsPath, JSON.stringify({ statusLine: { type: "command", command: "echo mine" } }));
    ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    expect(read(join(ccxHome, "launch-statusline.cmd"))).toBe("echo mine\n");

    // `ccx install` stashes the original and wraps the user's statusLine.
    writeFileSync(join(ccxHome, "statusline.original.cmd"), "echo mine\n");
    writeFileSync(
      userSettingsPath,
      JSON.stringify({ statusLine: { type: "command", command: "/x/ccx-statusline # ccx:managed" } }),
    );
    ensureLaunchSettings(ccxHome, { binDir, shell: null, userSettingsPath });
    expect(read(join(ccxHome, "launch-statusline.cmd"))).toBe("echo mine\n");
  });
});
