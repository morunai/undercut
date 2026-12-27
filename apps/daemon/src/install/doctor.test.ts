import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../testing";
import {
  type CcxInstallOptions,
  compareVersions,
  type DoctorCheck,
  type DoctorDeps,
  defaultHookBins,
  type ExecLike,
  ensureLaunchSettings,
  LAUNCHD_LABEL,
  runDoctor,
  SettingsInstaller,
  TESTED_CLAUDE_VERSION,
  TESTED_CODEX_VERSION,
} from ".";

const UID = process.getuid?.() ?? 501;
const TOKEN = "tok_0123456789abcdef0123456789abcdef";

interface World {
  deps: DoctorDeps;
  calls: string[][];
  install: CcxInstallOptions;
  ccxHome: string;
  home: string;
}

/** A fully healthy machine, all fakes; override pieces per test. */
async function world(
  over: { exec?: Record<string, { code: number; stdout: string } | "missing"> } = {},
): Promise<World> {
  const home = tempDir("doctor-");
  const ccxHome = join(home, ".ccx");
  mkdirSync(ccxHome, { recursive: true, mode: 0o700 });
  chmodSync(ccxHome, 0o700);
  writeFileSync(join(ccxHome, "token"), `${TOKEN}\n`, { mode: 0o600 });
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), "<plist/>");
  const install: CcxInstallOptions = {
    home,
    ccxHome,
    settingsPath: join(home, ".claude", "settings.json"),
    claudeMdPath: join(home, ".claude", "CLAUDE.md"),
    ...defaultHookBins(),
  };
  await new SettingsInstaller().install(install);
  ensureLaunchSettings(ccxHome, { binDir: dirname(install.hookBin), userSettingsPath: install.settingsPath });

  const table: Record<string, { code: number; stdout: string } | "missing"> = {
    "claude --version": { code: 0, stdout: `${TESTED_CLAUDE_VERSION} (Claude Code)\n` },
    "tmux -V": { code: 0, stdout: "tmux 3.6a\n" },
    [`launchctl print gui/${UID}/${LAUNCHD_LABEL}`]: { code: 0, stdout: "state = running\n\tpid = 4242\n" },
    ...over.exec,
  };
  const calls: string[][] = [];
  const exec: ExecLike = async (argv) => {
    calls.push(argv);
    const hit = table[argv.join(" ")];
    if (hit === undefined) throw new Error(`unexpected command: ${argv.join(" ")}`);
    if (hit === "missing") throw new Error("ENOENT");
    return { code: hit.code, stdout: hit.stdout, stderr: "" };
  };
  const deps: DoctorDeps = {
    env: { HOME: home, CCX_HOME: ccxHome, CCX_CLAUDE_BIN: "claude", CCX_DAEMON_URL: "http://127.0.0.1:47999" },
    exec,
    fetch: async (url, init) => {
      expect(url).toBe("http://127.0.0.1:47999/v1/health");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      return Response.json({ ok: true, pid: 77, startedAt: 1, version: "0.0.0" });
    },
    uid: UID,
    platform: "darwin",
    tailscale: async () => "100.64.0.5",
    install,
  };
  return { deps, calls, install, ccxHome, home };
}

const byName = (checks: DoctorCheck[]) => Object.fromEntries(checks.map((c) => [c.name, c]));

describe("ccx doctor", () => {
  test("a healthy machine: every check ok, only read-only commands run", async () => {
    const w = await world();
    const checks = await runDoctor(w.deps);
    expect(checks.map((c) => c.name)).toEqual([
      "claude",
      "tmux",
      "launch hooks",
      "hooks",
      "statusline",
      "mcp config",
      "CLAUDE.md",
      "daemon",
      "token",
      "tailscale",
      "launchd",
    ]);
    expect(checks.filter((c) => c.level !== "ok")).toEqual([]);
    const c = byName(checks);
    expect(c.claude?.detail).toBe(`${TESTED_CLAUDE_VERSION} (tested)`);
    expect(c.tmux?.detail).toBe("3.6a (tested)");
    expect(c.daemon?.detail).toContain("pid 77");
    expect(c.tailscale?.detail).toBe("100.64.0.5");
    expect(c.launchd?.detail).toContain("pid 4242");
    expect(w.calls.map((a) => a.join(" ")).sort()).toEqual(
      ["claude --version", "tmux -V", `launchctl print gui/${UID}/${LAUNCHD_LABEL}`].sort(),
    );
  });

  test("version drift: newer/older claude warns, old tmux fails, missing binaries fail", async () => {
    const newer = await world({ exec: { "claude --version": { code: 0, stdout: "2.2.0 (Claude Code)" } } });
    expect(byName(await runDoctor(newer.deps)).claude).toMatchObject({ level: "warn" });
    const older = await world({ exec: { "claude --version": { code: 0, stdout: "2.1.300 (Claude Code)" } } });
    expect(byName(await runDoctor(older.deps)).claude?.detail).toContain("older");
    const gone = await world({ exec: { "claude --version": "missing", "tmux -V": "missing" } });
    const c = byName(await runDoctor(gone.deps));
    expect(c.claude?.level).toBe("fail");
    expect(c.tmux?.level).toBe("fail");
    const oldTmux = await world({ exec: { "tmux -V": { code: 0, stdout: "tmux 3.1c" } } });
    expect(byName(await runDoctor(oldTmux.deps)).tmux?.level).toBe("fail");
    const nextTmux = await world({ exec: { "tmux -V": { code: 0, stdout: "tmux next-3.7" } } });
    expect(byName(await runDoctor(nextTmux.deps)).tmux?.level).toBe("ok");
  });

  test("Codex, where it is installed: too old warns, another version than the tested one is told", async () => {
    const dir = tempDir("doctor-codex-");
    const codex = join(dir, "codex");
    writeFileSync(codex, "", { mode: 0o755 });
    const check = async (version: string) => {
      const w = await world({ exec: { [`${codex} --version`]: { code: 0, stdout: `codex-cli ${version}\n` } } });
      return byName(await runDoctor({ ...w.deps, env: { ...w.deps.env, PATH: dir } })).codex;
    };
    expect(await check(TESTED_CODEX_VERSION)).toMatchObject({
      level: "ok",
      detail: `${TESTED_CODEX_VERSION} (tested)`,
    });
    expect(await check("0.200.0")).toMatchObject({
      level: "ok",
      detail: `0.200.0 (verified with ${TESTED_CODEX_VERSION})`,
    });
    expect(await check("0.150.0")).toMatchObject({ level: "warn", fix: "codex update" });
    // Not on the PATH in question: nothing is said, whatever this process would find.
    expect(byName(await runDoctor((await world()).deps)).codex).toBeUndefined();
  });

  test("global hooks not installed (the default) / partly / outdated", async () => {
    const w = await world();
    await new SettingsInstaller().uninstall(w.install);
    const checks = await runDoctor(w.deps);
    const c = byName(checks);
    expect(c.hooks).toMatchObject({ level: "info" });
    expect(c.hooks?.detail).toContain("optional");
    expect(c.statusline).toBeUndefined();
    expect(c["CLAUDE.md"]).toBeUndefined();
    expect(c["launch hooks"]?.level).toBe("ok");
    expect(checks.filter((x) => x.level === "fail")).toEqual([]);
    for (const x of checks) expect(x.fix ?? "").not.toMatch(/install-launchd|ccx daemon/);

    const partly = await world();
    const settingsPath = partly.install.settingsPath as string;
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    delete settings.hooks.PermissionRequest;
    writeFileSync(settingsPath, JSON.stringify(settings));
    const p = byName(await runDoctor(partly.deps));
    expect(p.hooks).toMatchObject({ level: "warn", fix: "ccx install --apply" });
    expect(p.hooks?.detail).toContain("PermissionRequest");

    const moved = await world();
    const outdated = await runDoctor({ ...moved.deps, install: { ...moved.install, shell: "/bin/zsh" } });
    expect(byName(outdated).hooks?.level).toBe("warn");
  });

  test("daemon down or token rejected", async () => {
    const w = await world();
    const down = await runDoctor({
      ...w.deps,
      fetch: async () => {
        throw new Error("Connection refused");
      },
    });
    expect(byName(down).daemon).toMatchObject({ level: "fail" });
    const rejected = await runDoctor({ ...w.deps, fetch: async () => new Response("", { status: 401 }) });
    expect(byName(rejected).daemon?.detail).toContain("rejected the token");
  });

  test("token permissions: loose modes fail with the chmod fix; missing token warns", async () => {
    const w = await world();
    chmodSync(join(w.ccxHome, "token"), 0o644);
    chmodSync(w.ccxHome, 0o755);
    const c = byName(await runDoctor(w.deps)).token;
    expect(c?.level).toBe("fail");
    expect(c?.detail).toContain("mode 644");
    expect(c?.detail).toContain("mode 755");
    expect(c?.fix).toContain("chmod 600");

    const other = await world();
    const foreign = byName(await runDoctor({ ...other.deps, uid: UID + 1 })).token;
    expect(foreign?.detail).toContain("owned by uid");
  });

  test("tailscale missing warns; CCX_TAILSCALE=off is info", async () => {
    const w = await world();
    expect(byName(await runDoctor({ ...w.deps, tailscale: async () => undefined })).tailscale?.level).toBe("warn");
    const off = await runDoctor({ ...w.deps, env: { ...w.deps.env, CCX_TAILSCALE: "off" } });
    expect(byName(off).tailscale?.level).toBe("info");
  });

  test("launchd: plist missing, not loaded, not macOS", async () => {
    const notLoaded = await world({
      exec: { [`launchctl print gui/${UID}/${LAUNCHD_LABEL}`]: { code: 113, stdout: "" } },
    });
    expect(byName(await runDoctor(notLoaded.deps)).launchd).toMatchObject({ level: "warn" });
    const linux = await world();
    const checks = await runDoctor({ ...linux.deps, platform: "linux" });
    expect(byName(checks).launchd?.level).toBe("info");
    expect(linux.calls.some((a) => a[0] === "launchctl")).toBe(false);
    const noPlist = await world();
    const env = { ...noPlist.deps.env, HOME: tempDir("empty-home-") };
    expect(byName(await runDoctor({ ...noPlist.deps, env })).launchd?.fix).toBe("ccx setup");
  });

  test("launch hooks: the settings Undercut starts claude with, and every script they run", async () => {
    const w = await world();
    const bin = join(tempDir("doctor-bin-"), "it's bin");
    mkdirSync(bin);
    for (const name of ["ccx-hook", "ccx-permission-hook", "ccx-relay", "ccx-statusline"])
      writeFileSync(join(bin, name), "");
    ensureLaunchSettings(w.ccxHome, { binDir: bin, userSettingsPath: w.install.settingsPath });
    expect(byName(await runDoctor(w.deps))["launch hooks"]).toMatchObject({ level: "ok" });
    rmSync(join(bin, "ccx-permission-hook"));
    const gone = byName(await runDoctor(w.deps))["launch hooks"];
    expect(gone).toMatchObject({ level: "fail", fix: "ccx setup" });
    expect(gone?.detail).toBe(`missing: ${join(bin, "ccx-permission-hook")}`);
    writeFileSync(join(bin, "ccx-permission-hook"), "");
    // What runs the hooks: one process on a Mac, the script elsewhere.
    const runs = join(bin, process.platform === "darwin" ? "ccx-relay" : "ccx-hook");
    rmSync(runs);
    for (const claudeVersion of ["2.1.100", "2.1.358"]) {
      ensureLaunchSettings(w.ccxHome, { binDir: bin, userSettingsPath: w.install.settingsPath, claudeVersion });
      expect(byName(await runDoctor(w.deps))["launch hooks"]?.detail).toBe(`missing: ${runs}`);
    }
    rmSync(join(w.ccxHome, "launch-settings.json"));
    expect(byName(await runDoctor(w.deps))["launch hooks"]).toMatchObject({ level: "warn", fix: "ccx setup" });
  });
});

test("compareVersions", () => {
  expect(compareVersions("2.1.346", "2.1.346")).toBe(0);
  expect(compareVersions("2.1.40", "2.1.346")).toBe(-1);
  expect(compareVersions("2.10.0", "2.9.9")).toBe(1);
  expect(compareVersions("3.6a", "3.6")).toBe(1);
  expect(compareVersions("3.2", "3.6a")).toBe(-1);
  expect(compareVersions("3.6a", "3.6b")).toBe(-1);
});

test("the page on what is relied on in Claude Code names the tested version and every check", () => {
  const root = join(import.meta.dir, "../../../..");
  const page = readFileSync(join(root, "docs/architecture/claude-code.md"), "utf8");
  expect(page).toContain(`Checked with Claude Code **${TESTED_CLAUDE_VERSION}**`);
  const checks = readFileSync(join(root, "apps/daemon/test/claude-contract.test.ts"), "utf8");
  const ids = [...checks.matchAll(/^ {2}test(?:\.concurrent)?\("(\[\w+\])/gm)].map((m) => m[1] as string);
  expect(ids.length).toBeGreaterThan(5);
  expect(ids.filter((id) => !page.includes(id))).toEqual([]);
});

test("the page on what is relied on in Codex names the tested version and every contract check", () => {
  const root = join(import.meta.dir, "../../../..");
  const page = readFileSync(join(root, "docs/architecture/codex.md"), "utf8");
  expect(page).toContain(`Checked with Codex **${TESTED_CODEX_VERSION}**`);
  const checks = readFileSync(join(root, "apps/daemon/test/codex-contract.test.ts"), "utf8");
  const ids = [...checks.matchAll(/^ {2}test(?:\.concurrent)?\("(\[\w+\])/gm)].map((m) => m[1] as string);
  expect(ids.length).toBeGreaterThan(3);
  expect(ids.filter((id) => !page.includes(id))).toEqual([]);
});
