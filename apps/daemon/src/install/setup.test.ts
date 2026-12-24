/**
 * `ccx setup` against temp homes, a recording fake `launchctl` and a fake health probe. Never the real
 * ~/Library/LaunchAgents, ~/.claude or launchctl.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { HealthResponse } from "@ccx/protocol";
import { tempDir } from "../testing";
import { ensureTerminalFiles } from "../threads/terminal";
import type { ExecLike } from "./doctor";
import { HELPER_APP, helperDir, helperExecutable } from "./helper";
import { ensureLaunchSettings, type InstallResult } from "./installer";
import {
  appBundleIdOf,
  daemonPath,
  installedExecutable,
  launchAgentPath,
  manifestPath,
  renderLaunchAgent,
  runSetup,
  runUninstall,
  type SetupDeps,
  type SetupOptions,
} from "./setup";

const EXPECT = { version: "0.2.0", build: "abc123" };

function world() {
  const root = realpathSync(tempDir("setup-"));
  const home = join(root, "home");
  const ccxHome = join(home, ".ccx");
  const binDir = join(root, "usr-local-bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir);
  const binary = join(root, "ccxd");
  writeFileSync(binary, "#!/bin/sh\necho v1\n", { mode: 0o755 });
  const calls: string[][] = [];
  let loaded = false;
  /** What `launchctl print` shows for the loaded service (its environment). */
  let loadedHome = ccxHome;
  let bootoutFails = false;
  /** `launchctl print` calls that still show the service after a successful bootout (launchd is asynchronous). */
  let bootoutLag = 0;
  let lagLeft = 0;
  /** `launchctl print` fails without saying whether the service exists (timeout, launchd error). */
  let printUnknown = false;
  let running: HealthResponse | undefined;
  const exec: ExecLike = async (argv) => {
    calls.push([...argv]);
    const sub = argv[1];
    if (sub === "print" && printUnknown) return { code: -1, stdout: "", stderr: "timed out" };
    if (sub === "print" && lagLeft > 0) {
      lagLeft--;
      return {
        code: 0,
        stdout: `gui/501/dev.ccx.daemon = {\n\tenvironment = {\n\t\tCCX_HOME => ${loadedHome}\n\t}\n}\n`,
        stderr: "",
      };
    }
    if (sub === "print") {
      return {
        code: loaded ? 0 : 113,
        stdout: loaded ? `gui/501/dev.ccx.daemon = {\n\tenvironment = {\n\t\tCCX_HOME => ${loadedHome}\n\t}\n}\n` : "",
        stderr: "",
      };
    }
    if (sub === "bootstrap") {
      loaded = true;
      running = { ok: true, version: EXPECT.version, build: EXPECT.build, pid: 4242, startedAt: 1 };
    }
    if (sub === "bootout") {
      if (bootoutFails) return { code: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
      loaded = false;
      lagLeft = bootoutLag;
      running = undefined;
    }
    if (sub === "kickstart")
      running = { ok: true, version: EXPECT.version, build: EXPECT.build, pid: 4343, startedAt: 2 };
    return { code: 0, stdout: "", stderr: "" };
  };
  const installs: string[] = [];
  const installer: SetupDeps["installer"] = {
    async install(opts) {
      installs.push(`install ${opts.hookBin}`);
      return {
        changes: [{ path: opts.settingsPath ?? "", action: "add", description: "hook" }],
        diff: "",
        notes: [],
      } as InstallResult;
    },
    async uninstall() {
      installs.push("uninstall");
      return { changes: [], diff: "", notes: [] } as InstallResult;
    },
  };
  const deps: SetupDeps = {
    exec,
    health: async () => running,
    waitMs: 200,
    sleep: async () => {},
    installer,
  };
  const opts: SetupOptions = {
    home,
    ccxHome,
    port: 47800,
    uid: 501,
    platform: "darwin",
    source: { kind: "binary", path: binary },
    expect: EXPECT,
    binDir,
    path: `${binDir}:/usr/bin:/bin`,
  };
  return {
    home,
    ccxHome,
    binDir,
    binary,
    calls,
    installs,
    deps,
    opts,
    setRunning: (h: HealthResponse | undefined) => {
      running = h;
    },
    setLoaded: (v: boolean) => {
      loaded = v;
    },
    setLoadedHome: (h: string) => {
      loadedHome = h;
    },
    setBootoutFails: (v: boolean) => {
      bootoutFails = v;
    },
    setBootoutLag: (n: number) => {
      bootoutLag = n;
    },
    setPrintUnknown: (v: boolean) => {
      printUnknown = v;
    },
  };
}

const verbs = (calls: string[][]) => calls.map((c) => c.slice(1, 2).join(" ")).filter((v) => v !== "print");

describe("ccx setup", () => {
  test("first run installs everything and bootstraps the LaunchAgent; a second run changes nothing", async () => {
    const w = world();
    const r = await runSetup(w.opts, w.deps);
    expect(r.ok).toBe(true);
    const exe = installedExecutable(w.ccxHome);
    expect(r.executable).toEqual({ path: exe, status: "created" });
    expect(readFileSync(exe, "utf8")).toBe(readFileSync(w.binary, "utf8"));
    for (const s of ["ccx-hook", "ccx-permission-hook", "ccx-statusline"]) {
      expect(lstatSync(join(r.hooksDir, s)).mode & 0o777).toBe(0o755);
    }
    expect(r.cli).toMatchObject({ path: join(w.binDir, "ccx"), status: "created", onPath: true });
    expect(readlinkSync(join(w.binDir, "ccx"))).toBe(exe);
    const plist = readFileSync(launchAgentPath(w.home), "utf8");
    expect(plist).toContain(`<string>${exe}</string>`);
    expect(plist).toContain(`<string>${w.ccxHome}</string>`);
    expect(plist).toContain("<key>AbandonProcessGroup</key>");
    expect(r.launchAgent).toMatchObject({ status: "created", action: "bootstrap" });
    expect(w.calls).toContainEqual(["launchctl", "bootstrap", "gui/501", launchAgentPath(w.home)]);
    expect(r.daemon).toEqual({
      url: "http://127.0.0.1:47800",
      healthy: true,
      version: "0.2.0",
      build: "abc123",
      pid: 4242,
    });
    expect(r.globalHooks).toBeUndefined();
    expect(w.installs).toEqual([]);

    w.calls.length = 0;
    const again = await runSetup(w.opts, w.deps);
    expect(again.ok).toBe(true);
    expect(again.executable.status).toBe("unchanged");
    expect(again.cli.status).toBe("unchanged");
    expect(again.launchAgent).toMatchObject({ status: "unchanged", action: "none" });
    expect(verbs(w.calls)).toEqual([]);
  });

  test("a shipped helper is installed, runs the daemon, and is not replaced by an update of the same version", async () => {
    const w = world();
    const ship = (version: string, content: string) => {
      const src = tempDir("helper-");
      const macos = join(src, HELPER_APP, "Contents", "MacOS");
      mkdirSync(macos, { recursive: true });
      writeFileSync(join(macos, "ccx-helper"), content, { mode: 0o755 });
      spawnSync("tar", ["-cf", join(w.binary, "..", "helper.tar"), "-C", src, HELPER_APP]);
      writeFileSync(join(w.binary, "..", "helper.version"), `${version}\n`);
    };
    const exe = helperExecutable(w.ccxHome);
    const plist = () => readFileSync(launchAgentPath(w.home), "utf8");
    const args = `<string>${exe}</string>\n    <string>run</string>\n    <string>${installedExecutable(w.ccxHome)}</string>\n    <string>daemon</string>`;

    // An installation from before the helper: its agent is reloaded, once launchd has let the old one go.
    await runSetup(w.opts, w.deps);
    expect(plist()).not.toContain("ccx-helper");
    ship("1", "one");
    w.setBootoutLag(3);
    w.calls.length = 0;
    const first = await runSetup(w.opts, w.deps);
    expect(first).toMatchObject({
      ok: true,
      helper: { path: exe, status: "created" },
      launchAgent: { action: "reload" },
    });
    expect(plist()).toContain(args);
    expect(w.calls.slice(-6).map((c) => c[1])).toEqual(["bootout", "print", "print", "print", "print", "bootstrap"]);

    ship("1", "rebuilt");
    expect((await runSetup(w.opts, w.deps)).helper?.status).toBe("unchanged");
    expect(readFileSync(exe, "utf8")).toBe("one");
    ship("2", "two");
    expect((await runSetup(w.opts, w.deps)).helper?.status).toBe("updated");
    expect(readFileSync(exe, "utf8")).toBe("two");

    await runUninstall(w.opts, w.deps);
    expect(existsSync(helperDir(w.ccxHome))).toBe(false);
  });

  test("an isolated instance has no helper unless asked", async () => {
    const w = world();
    writeFileSync(join(w.binary, "..", "helper.version"), "1\n");
    writeFileSync(join(w.binary, "..", "helper.tar"), "broken");
    expect((await runSetup({ ...w.opts, label: "dev.ccx.daemon.other" }, w.deps)).helper).toBeUndefined();
    const r = await runSetup({ ...w.opts, label: "dev.ccx.daemon.other", helper: true }, w.deps);
    expect(r.helper).toBeUndefined();
    expect(r.notes.join()).toContain("could not unpack the helper");
  });

  test("prerequisites are reported apart from the service: running is not ready to start Claude", async () => {
    const w = world();
    const paths: string[] = [];
    const r = await runSetup(w.opts, {
      ...w.deps,
      prerequisites: async (path) => {
        paths.push(path);
        return {
          tmux: { name: "tmux", ok: true, version: "3.6a" },
          claude: { name: "claude", ok: false, problem: "Claude Code is not installed" },
          git: { name: "git", ok: true },
          checkedAt: 1,
        };
      },
    });
    expect(r.ok).toBe(true);
    expect(r.ready).toEqual({ service: true, claude: false });
    expect(r.prerequisites?.claude.problem).toContain("not installed");
    // Checked with the PATH the LaunchAgent gives the daemon.
    expect(paths[0]).toContain("/usr/bin");
    // Without the check (tests, --no-start callers that skip it) nothing is reported.
    expect((await runSetup(w.opts, w.deps)).ready).toBeUndefined();
  });

  test("a new binary or a stale running daemon → kickstart; a changed plist → bootout + bootstrap", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    writeFileSync(w.binary, "#!/bin/sh\necho v2\n");
    w.calls.length = 0;
    const up = await runSetup(w.opts, w.deps);
    expect(up.executable.status).toBe("updated");
    expect(up.launchAgent.action).toBe("kickstart");
    expect(w.calls).toContainEqual(["launchctl", "kickstart", "-k", "gui/501/dev.ccx.daemon"]);
    expect(up.daemon?.pid).toBe(4343);

    w.setRunning({ ok: true, version: "0.1.0", pid: 1, startedAt: 1 });
    w.calls.length = 0;
    expect((await runSetup(w.opts, w.deps)).launchAgent.action).toBe("kickstart");

    w.calls.length = 0;
    const moved = await runSetup({ ...w.opts, port: 47999 }, w.deps);
    expect(moved.launchAgent).toMatchObject({ status: "updated", action: "reload" });
    expect(verbs(w.calls)).toEqual(["bootout", "bootstrap"]);
    expect(readFileSync(launchAgentPath(w.home), "utf8")).toContain("<key>CCX_PORT</key>");
  });

  test("a daemon not run by launchd holds the port: reported, nothing bootstrapped", async () => {
    const w = world();
    w.setRunning({ ok: true, version: "0.2.0", build: "abc123", pid: 777, startedAt: 1 });
    const r = await runSetup(w.opts, w.deps);
    expect(r.ok).toBe(false);
    expect(r.notes.join(" ")).toContain("not started by launchd");
    expect(verbs(w.calls)).toEqual([]);
  });

  test("an unhealthy daemon after start is reported with the log path", async () => {
    const w = world();
    const deps = { ...w.deps, health: async () => undefined };
    const r = await runSetup(w.opts, deps);
    expect(r.ok).toBe(false);
    expect(r.daemon?.healthy).toBe(false);
    expect(r.notes.join(" ")).toContain("daemon.err.log");
  });

  test("never replaces a `ccx` that is not ours; --no-start writes files only; global hooks are opt-in", async () => {
    const w = world();
    writeFileSync(join(w.binDir, "ccx"), "someone else's ccx", { mode: 0o755 });
    const r = await runSetup({ ...w.opts, start: false, globalHooks: true }, w.deps);
    expect(r.cli.status).toBe("conflict");
    expect(readFileSync(join(w.binDir, "ccx"), "utf8")).toBe("someone else's ccx");
    expect(r.launchAgent.action).toBe("skipped");
    expect(w.calls).toEqual([]);
    expect(r.globalHooks).toEqual({ status: "updated", changes: 1 });
    expect(w.installs).toEqual([`install ${join(w.ccxHome, "hooks", "ccx-hook")}`]);
  });

  test("from source: a wrapper script that execs bun on the CLI entry", async () => {
    const w = world();
    const r = await runSetup(
      { ...w.opts, start: false, source: { kind: "source", bun: "/opt/bun", entry: "/r/main.ts" } },
      w.deps,
    );
    expect(r.executable.status).toBe("created");
    const script = readFileSync(installedExecutable(w.ccxHome), "utf8");
    expect(script).toContain("exec '/opt/bun' '/r/main.ts' \"$@\"");
    expect(spawnSync("/bin/sh", ["-n", installedExecutable(w.ccxHome)]).status).toBe(0);
  });

  test("uninstall removes what setup added and keeps the data", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    writeFileSync(join(w.ccxHome, "token"), "secret");
    writeFileSync(join(w.ccxHome, "ccx.db"), "");
    w.calls.length = 0;
    const r = await runUninstall({ ...w.opts }, w.deps);
    expect(r).toMatchObject({
      ok: true,
      launchAgent: "removed",
      executable: "removed",
      cli: "removed",
      hooksDir: "unchanged",
    });
    expect(verbs(w.calls)).toEqual(["bootout"]);
    expect(existsSync(launchAgentPath(w.home))).toBe(false);
    // Claudes still running keep calling the hook scripts they started with.
    expect(existsSync(join(w.ccxHome, "hooks", "ccx-hook"))).toBe(true);
    expect(existsSync(join(w.ccxHome, "bin"))).toBe(false);
    expect(existsSync(join(w.binDir, "ccx"))).toBe(false);
    expect(existsSync(installedExecutable(w.ccxHome))).toBe(false);
    expect(readFileSync(join(w.ccxHome, "token"), "utf8")).toBe("secret");
    expect(existsSync(join(w.ccxHome, "ccx.db"))).toBe(true);
    expect(w.installs).toEqual(["uninstall"]);
  });

  test("setup run from a ccx terminal tab never puts the claude shim directory on the daemon's PATH", () => {
    const root = realpathSync(tempDir("setup-path-"));
    const shimDir = ensureTerminalFiles(join(root, "ccx")).shimDir;
    const realDir = join(root, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const path = daemonPath(join(root, "home"), `${shimDir}:${realDir}:/usr/bin`).split(":");
    expect(path).not.toContain(shimDir);
    expect(path[0]).toBe(realDir);
  });

  test("the daemon's PATH keeps every folder of the login PATH, so a tool installed there later is found", () => {
    const root = realpathSync(tempDir("setup-path-"));
    const home = join(root, "home");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const nvm = join(root, "nvm", "bin");
    const ports = join(root, "opt-local", "bin");
    const path = daemonPath(home, `${nvm}:${ports}:relative:/usr/bin`).split(":");
    expect(path[0]).toBe(join(home, ".local", "bin"));
    expect(path).toContain(nvm);
    expect(path).toContain(ports);
    expect(path).not.toContain("relative");
    expect(path.indexOf(ports)).toBeLessThan(path.indexOf("/sbin"));
    expect(new Set(path).size).toBe(path.length);
    // A tool installed afterwards in a folder that held none at setup time.
    mkdirSync(ports, { recursive: true });
    writeFileSync(join(ports, "ccx-test-tool"), "#!/bin/sh\n", { mode: 0o755 });
    expect(Bun.which("ccx-test-tool", { PATH: path.join(":") })).toBe(join(ports, "ccx-test-tool"));
  });

  test("a binary shipped inside an app: the LaunchAgent names the app (AssociatedBundleIdentifiers)", async () => {
    const w = world();
    const app = join(w.home, "Applications", "ccx.app");
    mkdirSync(join(app, "Contents", "Resources", "daemon"), { recursive: true });
    writeFileSync(
      join(app, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.ccx.mac</string></dict></plist>\n`,
    );
    const bundled = join(app, "Contents", "Resources", "daemon", "ccxd");
    writeFileSync(bundled, "#!/bin/sh\necho v1\n", { mode: 0o755 });
    expect(appBundleIdOf(bundled)).toBe("dev.ccx.mac");
    expect(appBundleIdOf(w.binary)).toBeUndefined();

    await runSetup({ ...w.opts, source: { kind: "binary", path: bundled } }, w.deps);
    const plist = readFileSync(launchAgentPath(w.home), "utf8");
    expect(plist).toMatch(/<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>dev\.ccx\.mac<\/string>/);
    if (process.platform === "darwin") expect(spawnSync("plutil", ["-lint", launchAgentPath(w.home)]).status).toBe(0);

    // `ccx setup` typed in a terminal (a binary outside any app): the agent keeps naming the app, no restart.
    w.calls.length = 0;
    const again = await runSetup(w.opts, w.deps);
    expect(readFileSync(launchAgentPath(w.home), "utf8")).toBe(plist);
    expect(again.launchAgent.status).toBe("unchanged");
    expect(verbs(w.calls)).not.toContain("bootout");

    // An explicit id wins; an invalid one is never written.
    await runSetup({ ...w.opts, appBundleId: "com.example.other" }, w.deps);
    expect(readFileSync(launchAgentPath(w.home), "utf8")).toContain("<string>com.example.other</string>");
    const bad = await runSetup({ ...w.opts, appBundleId: "x</string><key>" }, w.deps);
    expect(readFileSync(launchAgentPath(w.home), "utf8")).not.toContain("AssociatedBundleIdentifiers");
    expect(bad.notes.join(" ")).toContain("invalid app bundle id");
  });

  test("uninstall never touches another installation: other label, other CCX_HOME, a user's files", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    // A preview instance with its own CCX_HOME runs uninstall while the real agent (other CCX_HOME) is loaded.
    w.setLoadedHome("/Users/someone/.ccx");
    w.calls.length = 0;
    const r = await runUninstall({ ...w.opts }, w.deps);
    expect(r).toMatchObject({ ok: false, launchAgent: "conflict" });
    expect(verbs(w.calls)).toEqual([]); // no bootout of the production agent
    expect(existsSync(installedExecutable(w.ccxHome))).toBe(true);

    // A plist at the given path with another label is refused too.
    const other = join(w.home, "other.plist");
    writeFileSync(
      other,
      renderLaunchAgent({
        executable: "/x/ccx",
        home: w.home,
        ccxHome: w.ccxHome,
        path: "/usr/bin",
        label: "dev.ccx.other",
      }),
    );
    expect((await runUninstall({ ...w.opts, plistPath: other }, w.deps)).launchAgent).toBe("conflict");

    // Its own label: only its files go; a user's script in hooks/ stays (and so does the directory).
    w.setLoadedHome(w.ccxHome);
    writeFileSync(join(w.ccxHome, "hooks", "my-script"), "#!/bin/sh\n");
    const ok = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(ok.ok).toBe(true);
    expect(existsSync(join(w.ccxHome, "hooks", "my-script"))).toBe(true);
    expect(existsSync(join(w.ccxHome, "hooks", "ccx-hook"))).toBe(false);
  });

  test("a failed bootout stops uninstall before anything is removed", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    w.setBootoutFails(true);
    const r = await runUninstall({ ...w.opts }, w.deps);
    expect(r).toMatchObject({ ok: false, launchAgent: "failed" });
    expect(r.notes.join(" ")).toContain("Boot-out failed");
    expect(existsSync(launchAgentPath(w.home))).toBe(true);
    expect(existsSync(installedExecutable(w.ccxHome))).toBe(true);
  });

  test("launchd drops a booted-out service asynchronously: the first uninstall waits and succeeds", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    w.setBootoutLag(3);
    const r = await runUninstall({ ...w.opts }, { ...w.deps, bootoutWaitMs: 5000 });
    expect(r).toMatchObject({ ok: true, launchAgent: "removed", executable: "removed" });
    expect(existsSync(launchAgentPath(w.home))).toBe(false);
  });

  test("a service that never goes away, or a launchctl that cannot answer, stops uninstall", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    w.setBootoutLag(1_000_000);
    const stuck = await runUninstall({ ...w.opts }, { ...w.deps, bootoutWaitMs: 1 });
    expect(stuck).toMatchObject({ ok: false, launchAgent: "failed" });
    expect(existsSync(installedExecutable(w.ccxHome))).toBe(true);

    const w2 = world();
    await runSetup(w2.opts, w2.deps);
    w2.setPrintUnknown(true);
    const r = await runUninstall({ ...w2.opts }, w2.deps);
    expect(r).toMatchObject({ ok: false, launchAgent: "failed" });
    expect(r.notes.join(" ")).toContain("cannot tell");
    expect(existsSync(launchAgentPath(w2.home))).toBe(true);
    expect(existsSync(installedExecutable(w2.ccxHome))).toBe(true);
  });

  test("a file uninstall cannot remove is reported (ok: false) and the manifest is kept for a retry", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    const bin = join(w.ccxHome, "bin");
    chmodSync(bin, 0o500); // the executable cannot be unlinked
    try {
      const r = await runUninstall({ ...w.opts }, w.deps);
      expect(r.ok).toBe(false);
      expect(r.executable).toBe("failed");
      expect(r.notes.join(" ")).toContain("could not remove");
      expect(existsSync(manifestPath(w.ccxHome))).toBe(true);
    } finally {
      chmodSync(bin, 0o700);
    }
    const again = await runUninstall({ ...w.opts }, w.deps);
    expect(again).toMatchObject({ ok: true, executable: "removed" });
    expect(existsSync(manifestPath(w.ccxHome))).toBe(false);
  });

  test("global hooks that could not be removed keep their scripts", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    const failing = {
      ...w.deps,
      installer: {
        install: w.deps.installer?.install as never,
        uninstall: async () => {
          throw new Error("settings.json is not valid JSON");
        },
      },
    };
    const r = await runUninstall({ ...w.opts }, failing);
    expect(r).toMatchObject({ ok: false, globalHooks: "failed" });
    expect(existsSync(join(w.ccxHome, "hooks", "ccx-hook"))).toBe(true);
  });

  test("--purge deletes ccx's data only in a folder ccx owns; other files stay", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    writeFileSync(join(w.ccxHome, "token"), "secret");
    writeFileSync(join(w.ccxHome, "ccx.db"), "");
    writeFileSync(join(w.ccxHome, "logs", "daemon.err.log"), "x");
    const exportDir = join(w.ccxHome, "exports", `prj_${"a".repeat(26)}`, `thr_${"b".repeat(26)}`);
    mkdirSync(exportDir, { recursive: true });
    writeFileSync(join(exportDir, "2026-12-15T01-23-45-678Z.md"), "x");
    writeFileSync(join(exportDir, "2026-12-15T01-23-45-678Z-1.md"), "x");
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.data).toBe("removed");
    expect(existsSync(w.ccxHome)).toBe(false);

    // A shared folder pointed at by CCX_HOME: no marker, no ccx data → refused, nothing deleted.
    const shared = realpathSync(tempDir("shared-"));
    writeFileSync(join(shared, "notes.txt"), "mine");
    const refused = await runUninstall({ ...w.opts, ccxHome: shared, purge: true }, w.deps);
    expect(refused.data).toBe("conflict");
    expect(readFileSync(join(shared, "notes.txt"), "utf8")).toBe("mine");
    // An owned folder that also holds a user's file: data goes, the folder and the file stay.
    const w2 = world();
    await runSetup(w2.opts, w2.deps);
    writeFileSync(join(w2.ccxHome, "notes.txt"), "mine");
    const kept = await runUninstall({ ...w2.opts, purge: true }, w2.deps);
    expect(kept.data).toBe("updated");
    expect(readFileSync(join(w2.ccxHome, "notes.txt"), "utf8")).toBe("mine");
  });

  test("--purge never follows a symlinked logs/exports folder and deletes only files in ccx's own layout", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    writeFileSync(join(w.ccxHome, "ccx.db"), "");
    writeFileSync(join(w.ccxHome, "token"), "secret");
    // exports → the user's notes folder.
    const notes = realpathSync(tempDir("notes-"));
    mkdirSync(join(notes, `prj_${"a".repeat(26)}`, `thr_${"b".repeat(26)}`), { recursive: true });
    const victim = join(notes, `prj_${"a".repeat(26)}`, `thr_${"b".repeat(26)}`, "2026-12-15T01-23-45-678Z.md");
    writeFileSync(victim, "mine");
    writeFileSync(join(notes, "personal.md"), "mine");
    symlinkSync(notes, join(w.ccxHome, "exports"));
    // logs → another folder of the user's.
    const other = realpathSync(tempDir("other-logs-"));
    writeFileSync(join(other, "app.log"), "mine");
    rmSync(join(w.ccxHome, "logs"), { recursive: true });
    symlinkSync(other, join(w.ccxHome, "logs"));
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.data).toBe("updated");
    expect(readFileSync(victim, "utf8")).toBe("mine");
    expect(readFileSync(join(notes, "personal.md"), "utf8")).toBe("mine");
    expect(readFileSync(join(other, "app.log"), "utf8")).toBe("mine");
    expect(lstatSync(join(w.ccxHome, "exports")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(w.ccxHome, "ccx.db"))).toBe(false);

    // Markdown outside the exporter's layout (prj_/thr_/<timestamp>.md) stays.
    const w2 = world();
    await runSetup(w2.opts, w2.deps);
    mkdirSync(join(w2.ccxHome, "exports", "drafts"), { recursive: true });
    writeFileSync(join(w2.ccxHome, "exports", "drafts", "plan.md"), "mine");
    writeFileSync(join(w2.ccxHome, "exports", "readme.md"), "mine");
    const r2 = await runUninstall({ ...w2.opts, purge: true }, w2.deps);
    expect(r2.data).toBe("updated");
    expect(readFileSync(join(w2.ccxHome, "exports", "drafts", "plan.md"), "utf8")).toBe("mine");
    expect(readFileSync(join(w2.ccxHome, "exports", "readme.md"), "utf8")).toBe("mine");
  });

  test("setup never plants its ownership marker in a folder that already held files", async () => {
    const w = world();
    mkdirSync(w.ccxHome, { recursive: true });
    writeFileSync(join(w.ccxHome, "notes.txt"), "mine");
    await runSetup(w.opts, w.deps);
    expect(existsSync(join(w.ccxHome, ".ccx-home"))).toBe(false);
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.data).toBe("conflict");
    expect(readFileSync(join(w.ccxHome, "notes.txt"), "utf8")).toBe("mine");
    // A folder ccx creates gets it.
    const w2 = world();
    await runSetup(w2.opts, w2.deps);
    expect(existsSync(join(w2.ccxHome, ".ccx-home"))).toBe(true);
  });

  test("after --purge, the hook commands claudes already loaded exit 0 instead of blocking them", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    const hooks = join(w.ccxHome, "hooks");
    const settings = JSON.parse(
      readFileSync(
        ensureLaunchSettings(w.ccxHome, { binDir: hooks, userSettingsPath: join(w.home, "none.json") }),
        "utf8",
      ),
    ) as { hooks: Record<string, { hooks: { command: string }[] }[]>; statusLine: { command: string } };
    const commands = [
      ...Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command))),
      settings.statusLine.command,
    ];
    expect(commands.every((c) => c.includes(hooks))).toBe(true);
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.hooksDir).toBe("removed");
    expect(existsSync(hooks)).toBe(false);
    for (const command of commands) {
      const out = spawnSync("/bin/sh", ["-c", command], { input: "{}", env: { PATH: "/usr/bin:/bin", HOME: w.home } });
      expect({ command, status: out.status, out: out.stdout.length + out.stderr.length }).toEqual({
        command,
        status: 0,
        out: 0,
      });
    }
  });

  test("--purge deletes the files sent from a phone and the launch files; a linked or stray upload stays", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    const upload = join(w.ccxHome, "uploads", `thr_${"b".repeat(26)}`, "1766000000000-abcd1234");
    mkdirSync(upload, { recursive: true });
    writeFileSync(join(upload, "IMG_0001.jpg"), "x");
    mkdirSync(join(w.ccxHome, "uploads", "drops", "1766000000001-0123abcd"), { recursive: true });
    writeFileSync(join(w.ccxHome, "uploads", "drops", "1766000000001-0123abcd", "notes.md"), "x");
    mkdirSync(join(w.ccxHome, "prompts"));
    writeFileSync(join(w.ccxHome, "prompts", `thr_${"b".repeat(26)}-${crypto.randomUUID()}`), "a long prompt");
    writeFileSync(join(w.ccxHome, "claude-launch.json"), "{}");
    writeFileSync(join(w.ccxHome, "launch-statusline.cmd"), "");
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.data).toBe("removed");
    expect(existsSync(w.ccxHome)).toBe(false);

    const w2 = world();
    await runSetup(w2.opts, w2.deps);
    const mine = realpathSync(tempDir("photos-"));
    mkdirSync(join(mine, "1766000000000-abcd1234"));
    writeFileSync(join(mine, "1766000000000-abcd1234", "IMG.jpg"), "mine");
    mkdirSync(join(w2.ccxHome, "uploads"));
    symlinkSync(mine, join(w2.ccxHome, "uploads", "drops"));
    writeFileSync(join(w2.ccxHome, "uploads", "stray.txt"), "mine");
    const r2 = await runUninstall({ ...w2.opts, purge: true }, w2.deps);
    expect(r2.data).toBe("updated");
    expect(readFileSync(join(mine, "1766000000000-abcd1234", "IMG.jpg"), "utf8")).toBe("mine");
    expect(readFileSync(join(w2.ccxHome, "uploads", "stray.txt"), "utf8")).toBe("mine");
    expect(r2.notes.join(" ")).toContain("files ccx does not recognise");
  });

  test("--purge also removes the terminal-tab folder and the zsh state written into it", async () => {
    const w = world();
    await runSetup(w.opts, w.deps);
    const paths = ensureTerminalFiles(w.ccxHome);
    writeFileSync(join(paths.zdotdir, ".zsh_history"), ": 1:0;ls\n");
    writeFileSync(join(paths.zdotdir, ".zcompdump"), "");
    const r = await runUninstall({ ...w.opts, purge: true }, w.deps);
    expect(r.data).toBe("removed");
    expect(existsSync(join(w.ccxHome, "shell"))).toBe(false);
    expect(existsSync(w.ccxHome)).toBe(false);
  });

  test("daemon settings persist into the LaunchAgent and survive a setup that does not repeat them", async () => {
    const w = world();
    await runSetup(
      { ...w.opts, settings: { CCX_TAILSCALE: "off", CCX_TMUX_SOCKET: "mine", CCX_HOME: "/nope" } },
      w.deps,
    );
    let plist = readFileSync(launchAgentPath(w.home), "utf8");
    expect(plist).toContain("<key>CCX_TAILSCALE</key>\n    <string>off</string>");
    expect(plist).toContain("<key>CCX_TMUX_SOCKET</key>");
    // An upgrade run without those variables keeps them; an empty value removes one.
    await runSetup({ ...w.opts, settings: { CCX_TMUX_SOCKET: "" } }, w.deps);
    plist = readFileSync(launchAgentPath(w.home), "utf8");
    expect(plist).toContain("<key>CCX_TAILSCALE</key>\n    <string>off</string>");
    expect(plist).not.toContain("CCX_TMUX_SOCKET");
    expect(plist).not.toContain("/nope");
  });

  test("a custom label and plist path (isolated instances)", async () => {
    const w = world();
    const plistPath = join(w.home, "agents", "dev.ccx.preview.plist");
    await runSetup({ ...w.opts, label: "dev.ccx.preview", plistPath }, w.deps);
    expect(readFileSync(plistPath, "utf8")).toContain("<string>dev.ccx.preview</string>");
    expect(w.calls).toContainEqual(["launchctl", "bootstrap", "gui/501", plistPath]);
    expect(existsSync(launchAgentPath(w.home))).toBe(false);
    w.calls.length = 0;
    const r = await runUninstall({ ...w.opts, label: "dev.ccx.preview" }, w.deps); // plist found via the manifest
    expect(r.launchAgent).toBe("removed");
    expect(w.calls).toContainEqual(["launchctl", "bootout", "gui/501/dev.ccx.preview"]);
    await expect(runSetup({ ...w.opts, label: "bad label" }, w.deps)).rejects.toThrow(/invalid launchd label/);
  });

  test("the plist is valid (plutil) and escapes paths", () => {
    const plist = renderLaunchAgent({ executable: "/a & b/ccx", home: "/h", ccxHome: "/h/.ccx", path: "/usr/bin" });
    expect(plist).toContain("/a &amp; b/ccx");
    if (process.platform !== "darwin") return;
    const dir = tempDir("plist-");
    const file = join(dir, "x.plist");
    writeFileSync(file, plist);
    expect(spawnSync("plutil", ["-lint", file]).status).toBe(0);
  });
});
