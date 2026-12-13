import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASE_PATH,
  DAEMON_ENTRY,
  type Io,
  LABEL,
  type PlistVars,
  parseArgs,
  REPO_ROOT,
  renderPlist,
  resolveVars,
  run,
  TEMPLATE_PATH,
  targetPath,
  xmlEscape,
} from "./install-launchd";

const SCRIPT = join(import.meta.dir, "install-launchd.ts");

function tempHome(): string {
  // Never the real ~: every test gets its own HOME under the OS temp dir.
  return mkdtempSync(join(tmpdir(), "ccx-launchd-test-"));
}

function fakeIo(home: string, platform: NodeJS.Platform = "darwin") {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    platform,
    env: { HOME: home },
    execPath: "/opt/homebrew/bin/bun",
    uid: 501,
  };
  return { io, out, err };
}

const vars: PlistVars = {
  LABEL,
  BUN: "/opt/homebrew/bin/bun",
  ENTRY: DAEMON_ENTRY,
  WORKDIR: REPO_ROOT,
  HOME: "/Users/someone",
  CCX_HOME: "/Users/someone/.ccx",
  LOG_DIR: "/Users/someone/.ccx/logs",
  PATH: "/opt/homebrew/bin:/usr/bin:/bin",
};

describe("parseArgs", () => {
  test("defaults to dry-run", () => {
    expect(parseArgs([])).toEqual({ apply: false, help: false });
  });
  test("parses flags", () => {
    expect(parseArgs(["--apply", "--bun", "/x/bun", "--ccx-home", "/h"])).toEqual({
      apply: true,
      help: false,
      bun: "/x/bun",
      ccxHome: "/h",
    });
  });
  test("rejects unknown flags and missing values", () => {
    expect(() => parseArgs(["--load"])).toThrow("unknown argument");
    expect(() => parseArgs(["--bun"])).toThrow("needs a value");
    expect(() => parseArgs(["--bun", "--apply"])).toThrow("needs a value");
  });
});

describe("renderPlist", () => {
  const template = readFileSync(TEMPLATE_PATH, "utf8");

  test("fills every placeholder and keeps required launchd keys", () => {
    const out = renderPlist(template, vars);
    expect(out).not.toContain("{{");
    expect(out).not.toContain("<!--");
    expect(out.startsWith('<?xml version="1.0"')).toBe(true);
    for (const key of [
      "Label",
      "ProgramArguments",
      "RunAtLoad",
      "KeepAlive",
      "AbandonProcessGroup",
      "StandardOutPath",
      "StandardErrorPath",
      "EnvironmentVariables",
    ]) {
      expect(out).toContain(`<key>${key}</key>`);
    }
    expect(out).toContain(`<string>${LABEL}</string>`);
    expect(out).toMatch(
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/homebrew\/bin\/bun<\/string>\s*<string>[^<]*apps\/daemon\/src\/cli\/main\.ts<\/string>\s*<string>daemon<\/string>/,
    );
    expect(out).toContain("<string>/Users/someone/.ccx/logs/daemon.out.log</string>");
    expect(out).toContain("<string>/Users/someone/.ccx/logs/daemon.err.log</string>");
    expect(out).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(out).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
  });

  test("escapes XML in values", () => {
    const out = renderPlist(template, { ...vars, HOME: "/Users/a&b<c>" });
    expect(out).toContain("<string>/Users/a&amp;b&lt;c&gt;</string>");
    expect(xmlEscape(`"'`)).toBe("&quot;&apos;");
  });

  test("throws on unknown placeholders", () => {
    expect(() => renderPlist("<plist>{{NOPE}}</plist>", vars)).toThrow("{{NOPE}}");
    expect(() => renderPlist("<plist>{{lower}}</plist>", vars)).toThrow("malformed");
  });

  test.if(process.platform === "darwin")("output passes plutil -lint", () => {
    const dir = tempHome();
    const file = join(dir, "x.plist");
    writeFileSync(file, renderPlist(template, vars));
    const r = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    expect(r.status).toBe(0);
  });
});

describe("resolveVars", () => {
  test("derives CCX_HOME, logs and PATH (bun dir first, Homebrew included)", () => {
    const v = resolveVars({ apply: false, help: false }, { HOME: "/Users/u" }, "/Users/u/.bun/bin/bun");
    expect(v.CCX_HOME).toBe("/Users/u/.ccx");
    expect(v.LOG_DIR).toBe("/Users/u/.ccx/logs");
    expect(v.PATH.split(":")[0]).toBe("/Users/u/.bun/bin");
    expect(v.PATH.split(":")).toContain("/opt/homebrew/bin");
  });
  test("puts the directory of `claude` on PATH (native installer: ~/.local/bin is not on launchd's PATH)", () => {
    const opts = { apply: false, help: false };
    const v = resolveVars(opts, { HOME: "/Users/u" }, "/opt/homebrew/bin/bun", "/Users/u/.local/bin/claude");
    expect(v.PATH.split(":")).toEqual(["/opt/homebrew/bin", "/Users/u/.local/bin", ...BASE_PATH.slice(1)]);
    expect(resolveVars(opts, { HOME: "/Users/u" }, "/opt/homebrew/bin/bun").PATH).toBe(BASE_PATH.join(":"));
    expect(resolveVars(opts, { HOME: "/Users/u" }, "/opt/homebrew/bin/bun", "claude").PATH).toBe(BASE_PATH.join(":"));
  });
  test("honours CCX_HOME and --ccx-home; rejects relative paths", () => {
    expect(resolveVars({ apply: false, help: false }, { HOME: "/h", CCX_HOME: "/c" }, "/b/bun").CCX_HOME).toBe("/c");
    expect(
      resolveVars({ apply: false, help: false, ccxHome: "/d" }, { HOME: "/h", CCX_HOME: "/c" }, "/b/bun").CCX_HOME,
    ).toBe("/d");
    expect(() => resolveVars({ apply: false, help: false, ccxHome: "rel" }, { HOME: "/h" }, "/b/bun")).toThrow(
      "absolute",
    );
    expect(() => resolveVars({ apply: false, help: false, bun: "bun" }, { HOME: "/h" }, "/b/bun")).toThrow("absolute");
  });
});

describe("run", () => {
  test("dry-run prints the plist and writes nothing", () => {
    const home = tempHome();
    const { io, out, err } = fakeIo(home);
    expect(run([], io)).toBe(0);
    expect(out.join("")).toContain(`<string>${LABEL}</string>`);
    expect(err.join("")).toContain("dry-run");
    expect(existsSync(join(home, "Library"))).toBe(false);
    expect(existsSync(join(home, ".ccx"))).toBe(false);
  });

  test("--apply writes the plist (0644) and log dir, never loads it", () => {
    const home = tempHome();
    const { io, err } = fakeIo(home);
    expect(run(["--apply"], io)).toBe(0);
    const target = targetPath(home);
    expect(target).toBe(join(home, "Library/LaunchAgents/dev.ccx.daemon.plist"));
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(readFileSync(target, "utf8")).toContain(`<string>${home}/.ccx/logs/daemon.err.log</string>`);
    expect(statSync(join(home, ".ccx/logs")).isDirectory()).toBe(true);
    expect(err.join("\n")).toContain("Not loaded");
    expect(err.join("\n")).toContain(`launchctl bootstrap gui/501 ${target}`);
  });

  test("--apply refuses on non-macOS", () => {
    const home = tempHome();
    const { io, err } = fakeIo(home, "linux");
    expect(run(["--apply"], io)).toBe(1);
    expect(err.join("")).toContain("macOS only");
    expect(existsSync(join(home, "Library"))).toBe(false);
  });

  test("usage errors exit 2", () => {
    const { io, err } = fakeIo(tempHome());
    expect(run(["--nope"], io)).toBe(2);
    expect(err.join("")).toContain("usage:");
  });
});

test("CLI: dry-run stdout is exactly the plist", () => {
  const home = tempHome();
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, CCX_HOME: join(home, ".ccx") },
  });
  expect(r.status).toBe(0);
  expect(r.stdout.startsWith("<?xml")).toBe(true);
  expect(r.stdout.trimEnd().endsWith("</plist>")).toBe(true);
  expect(r.stderr).toContain("dry-run");
  // (bun itself may create ~/Library/Caches under the temp HOME; only LaunchAgents matters)
  expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
});
