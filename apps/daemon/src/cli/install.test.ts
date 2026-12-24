import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCHD_LABEL, TESTED_CLAUDE_VERSION } from "../install";
import { tempDir } from "../testing";
import { EXIT } from "./errors";
import { type CliDeps, runCli } from "./run";

const ORIGINAL = '{\n  "model": "opus"\n}\n';

function env() {
  const home = tempDir("cli-install-");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), ORIGINAL);
  return { HOME: home, CCX_HOME: join(home, ".ccx") };
}

async function cli(argv: string[], deps: Partial<CliDeps>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, { cwd: "/", ...deps });
  return { code, out, err };
}

const read = (p: string) => readFileSync(p, "utf8");

describe("ccx install / uninstall", () => {
  test("dry run by default: prints the diff and the hook list, writes nothing", async () => {
    const e = env();
    const settings = join(e.HOME, ".claude", "settings.json");
    const r = await cli(["install"], { env: e });
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain(`--- a${settings}`);
    expect(text).toContain("+ hook PermissionRequest (matcher *, timeout 600)");
    expect(text).toContain("+ hook PostToolUse (matcher Agent|Task|Bash, timeout 5)");
    expect(text).toContain("CLAUDE.md rename_thread line");
    expect(text).toContain("dry run");
    expect(read(settings)).toBe(ORIGINAL);
    expect(existsSync(e.CCX_HOME)).toBe(false);
  });

  test("--apply, idempotent, then uninstall --apply restores the file", async () => {
    const e = env();
    const settings = join(e.HOME, ".claude", "settings.json");
    const md = join(e.HOME, "custom", "CLAUDE.md");
    const applied = await cli(["install", "--apply", "--claude-md", md], { env: e });
    expect(applied.code).toBe(0);
    expect(applied.out.join("\n")).toContain("backup: ");
    expect(JSON.parse(read(settings)).hooks.PermissionRequest).toHaveLength(1);
    expect(read(md)).toContain("rename_thread");
    expect(existsSync(join(e.CCX_HOME, "mcp.json"))).toBe(true);
    expect((await cli(["install", "--claude-md", md], { env: e })).out).toEqual(["already installed; nothing to do"]);
    const json = await cli(["install", "--json", "--claude-md", md], { env: e });
    expect(JSON.parse(json.out[0] as string)).toMatchObject({ dryRun: true, diff: "" });
    expect((await cli(["uninstall", "--apply", "--claude-md", md], { env: e })).code).toBe(0);
    expect(read(settings)).toBe(ORIGINAL);
    expect(existsSync(md)).toBe(false);
    expect(existsSync(join(e.CCX_HOME, "mcp.json"))).toBe(false);
  });

  test("--settings is resolved against cwd; --no-claude-md / --no-mcp / --no-statusline / --harden", async () => {
    const e = env();
    const dir = tempDir("cli-settings-");
    const r = await cli(
      ["install", "--apply", "--settings", "s.json", "--no-claude-md", "--no-mcp", "--no-statusline", "--harden"],
      { env: e, cwd: dir },
    );
    expect(r.code).toBe(0);
    const s = JSON.parse(read(join(dir, "s.json")));
    expect(s.statusLine).toBeUndefined();
    expect(s.permissions.deny).toHaveLength(2);
    expect(existsSync(join(e.HOME, ".claude", "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(e.CCX_HOME, "mcp.json"))).toBe(false);
    expect(read(join(e.HOME, ".claude", "settings.json"))).toBe(ORIGINAL);
  });

  test("usage errors and malformed settings", async () => {
    const e = env();
    expect((await cli(["install", "extra"], { env: e })).code).toBe(EXIT.usage);
    expect((await cli(["install", "--claude-md", "x", "--no-claude-md"], { env: e })).code).toBe(EXIT.usage);
    writeFileSync(join(e.HOME, ".claude", "settings.json"), "{ nope");
    const r = await cli(["install", "--apply"], { env: e });
    expect(r.code).toBe(EXIT.error);
    expect(r.err.join("\n")).toContain("not valid JSON");
    const help = await cli(["help", "install"], { env: e });
    expect(help.out.join("\n")).toContain("usage: ccx install");
  });
});

describe("ccx doctor", () => {
  test("prints one line per check and exits 1 when something fails (fakes only)", async () => {
    const e = env();
    const calls: string[] = [];
    const deps: Partial<CliDeps> = {
      env: { ...e, CCX_CLAUDE_BIN: "claude", CCX_DAEMON_URL: "http://127.0.0.1:47999" },
      exec: async (argv) => {
        calls.push(argv.join(" "));
        if (argv[0] === "claude") return { code: 0, stdout: `${TESTED_CLAUDE_VERSION} (Claude Code)`, stderr: "" };
        if (argv[0] === "tmux") return { code: 0, stdout: "tmux 3.6a", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
      fetch: async () => {
        throw new Error("Connection refused");
      },
      uid: process.getuid?.() ?? 501,
      platform: "darwin",
      tailscale: async () => undefined,
    };
    const r = await cli(["doctor"], deps);
    expect(r.code).toBe(EXIT.error);
    const text = r.out.join("\n");
    expect(text).toMatch(/^ok {4}claude/m);
    expect(text).toMatch(/^info {2}hooks/m);
    expect(text).toMatch(/^FAIL {2}daemon/m);
    expect(text).toMatch(/^warn {2}launchd/m);
    expect(text).toContain("→ ccx install --apply");
    // launchctl is never reached without the plist; nothing outside the fakes ran.
    expect(calls.sort()).toEqual(["claude --version", "tmux -V"]);

    const json = await cli(["doctor", "--json"], deps);
    const checks = JSON.parse(json.out[0] as string) as { name: string; level: string }[];
    expect(checks.find((c) => c.name === "tailscale")?.level).toBe("warn");
    expect(LAUNCHD_LABEL).toBe("dev.ccx.daemon");
  });
});
