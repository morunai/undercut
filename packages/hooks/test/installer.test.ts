import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_REGISTRATIONS, PERMISSION_HOOK_TIMEOUT_SEC } from "@ccx/protocol";
import { main } from "../src/cli";
import {
  applyPlan,
  CLAUDE_MD_LINE,
  getStatus,
  HARDEN_STASH,
  HOOK_EVENTS,
  HOOK_TIMEOUT_S,
  hardenRules,
  InstallerError,
  MANAGED_MARKER,
  MCP_CONFIG_FILE,
  mcpConfigPath,
  type Options,
  planInstall,
  planUninstall,
  renderMcpConfig,
  resolveOptions,
  STASH_CMD,
  STASH_JSON,
} from "../src/installer";
import { BIN, basePath, FIXTURES, mockDaemon, must, run, TOKEN } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(must(dirs.pop()), { recursive: true, force: true });
});

function setup(fixture: string | null, extra: Partial<Options> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ccx-install-test-"));
  dirs.push(dir);
  const settingsPath = join(dir, "claude", "settings.json");
  const ccxHome = join(dir, "ccx");
  if (fixture) {
    Bun.spawnSync(["mkdir", "-p", join(dir, "claude")]);
    copyFileSync(join(FIXTURES, fixture), settingsPath);
  }
  const opts = resolveOptions({ settingsPath, ccxHome, binDir: BIN, shell: "/bin/dash", ...extra });
  return { dir, settingsPath, ccxHome, opts };
}

const read = (p: string) => readFileSync(p, "utf8");
const install = (o: Options) => applyPlan(planInstall(o));
const uninstall = (o: Options) => applyPlan(planUninstall(o));
const userFiles = (dir: string) => readdirSync(dir).filter((f) => !f.includes(".ccx-backup-"));

describe("install on an Orca-like multi-event settings.json", () => {
  test("leaves every existing hook group byte-identical and in order; appends ours last", () => {
    const { settingsPath, opts } = setup("orca-settings.json");
    const before = JSON.parse(read(settingsPath));
    install(opts);
    const after = JSON.parse(read(settingsPath));
    for (const [ev, groups] of Object.entries(before.hooks) as [string, unknown[]][]) {
      const now = after.hooks[ev] as unknown[];
      // existing groups untouched, same order, same position
      expect(JSON.stringify(now.slice(0, groups.length))).toBe(JSON.stringify(groups));
    }
    for (const spec of HOOK_EVENTS) {
      const groups = after.hooks[spec.event];
      const ours = groups.at(-1);
      expect(ours.hooks).toHaveLength(1);
      const expected =
        spec.event === "PermissionRequest"
          ? `ccx-permission-hook ${MANAGED_MARKER}`
          : `ccx-hook ${spec.event} ${MANAGED_MARKER}`;
      expect(ours.hooks[0].command).toEndWith(expected);
      expect(ours.matcher).toBe(spec.matcher);
      expect(ours.hooks[0].timeout).toBe(spec.timeout);
      expect(groups.filter((g: unknown) => JSON.stringify(g).includes(MANAGED_MARKER))).toHaveLength(1);
    }
    // Orca's own PermissionRequest group still runs first; ours is appended after it.
    expect(after.hooks.PermissionRequest.slice(0, -1)).toEqual(before.hooks.PermissionRequest);
    // unknown keys + key order preserved
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(after.tui).toEqual(before.tui);
    expect(after.unicode).toBe(before.unicode);
    // statusLine: only command replaced, other fields kept
    expect(after.statusLine.padding).toBe(1);
    expect(after.statusLine.command).toContain(`ccx-statusline ${MANAGED_MARKER}`);
  });

  test("Orca entries are byte-identical in the file text too", () => {
    const { settingsPath, opts } = setup("orca-settings.json");
    const orig = read(settingsPath);
    install(opts);
    const text = read(settingsPath);
    const orcaLines = orig.split("\n").filter((l) => l.includes("orca-hook") || l.includes("audit-bash"));
    for (const l of orcaLines) expect(text).toContain(l);
  });

  test("idempotent: second install plans no changes and writes nothing", () => {
    const { dir, settingsPath, opts } = setup("orca-settings.json");
    install(opts);
    const once = read(settingsPath);
    const plan = planInstall(opts);
    expect(plan.changes).toEqual([]);
    applyPlan(plan);
    expect(read(settingsPath)).toBe(once);
    expect(readdirSync(join(dir, "claude")).filter((f) => f.includes(".ccx-backup-"))).toHaveLength(1);
  });

  test("uninstall restores the original file byte-for-byte and removes the stash", () => {
    const { settingsPath, ccxHome, opts } = setup("orca-settings.json");
    const orig = read(settingsPath);
    install(opts);
    expect(JSON.parse(read(join(ccxHome, STASH_JSON))).original).toEqual(JSON.parse(orig).statusLine);
    expect(read(join(ccxHome, STASH_CMD))).toBe("bash ~/.claude/statusline.sh\n");
    uninstall(opts);
    expect(read(settingsPath)).toBe(orig);
    expect(existsSync(join(ccxHome, STASH_JSON))).toBe(false);
    expect(existsSync(join(ccxHome, STASH_CMD))).toBe(false);
    expect(planUninstall(opts).changes).toEqual([]);
  });

  test("re-install after a moved binDir updates our entries in place, not duplicates", () => {
    const { settingsPath, ccxHome, opts } = setup("orca-settings.json");
    install(opts);
    install({ ...opts, binDir: "/opt/ccx dir/bin" });
    const after = JSON.parse(read(settingsPath));
    const all = JSON.stringify(after);
    expect(all.split(MANAGED_MARKER).length - 1).toBe(HOOK_EVENTS.length + 1);
    expect(after.hooks.Stop.at(-1).hooks[0].command).toBe(
      `[ ! -r '/opt/ccx dir/bin/ccx-hook' ] || CCX_HOME=${ccxHome} exec /bin/dash '/opt/ccx dir/bin/ccx-hook' Stop ${MANAGED_MARKER}`,
    );
    // stash still holds the user's original, not our wrapper
    uninstall(opts);
    expect(JSON.parse(read(settingsPath)).statusLine.command).toBe("bash ~/.claude/statusline.sh");
  });

  test("uninstall keeps a user hook that was added into our group", () => {
    const { settingsPath, opts } = setup("orca-settings.json");
    install(opts);
    const s = JSON.parse(read(settingsPath));
    s.hooks.Stop.at(-1).hooks.push({ type: "command", command: "echo mine" });
    writeFileSync(settingsPath, `${JSON.stringify(s, null, 2)}\n`);
    uninstall(opts);
    const after = JSON.parse(read(settingsPath));
    expect(after.hooks.Stop.at(-1)).toEqual({ hooks: [{ type: "command", command: "echo mine" }] });
  });
});

describe("safety", () => {
  test("backup is taken before writing and contains the original bytes", () => {
    const { dir, settingsPath, opts } = setup("orca-settings.json");
    const orig = read(settingsPath);
    const res = install(opts);
    expect(res.backups).toHaveLength(1);
    expect(read(must(res.backups[0]))).toBe(orig);
    expect(must(res.backups[0])).toMatch(/settings\.json\.ccx-backup-\d{8}T\d{9}Z$/);
    // atomic write leaves no temp files
    expect(readdirSync(join(dir, "claude")).filter((f) => f.includes("ccx-tmp"))).toEqual([]);
  });

  test("malformed JSON: refuse, write nothing (no backup, no stash)", () => {
    const { dir, settingsPath, ccxHome, opts } = setup("malformed-settings.json");
    const orig = read(settingsPath);
    expect(() => planInstall(opts)).toThrow(InstallerError);
    expect(() => planUninstall(opts)).toThrow(InstallerError);
    expect(read(settingsPath)).toBe(orig);
    expect(readdirSync(join(dir, "claude"))).toEqual(["settings.json"]);
    expect(existsSync(ccxHome)).toBe(false);
  });

  test("wrong shapes are refused", () => {
    for (const bad of ["[]", '{"hooks": []}', '{"hooks": {"Stop": {}}}', '{"statusLine": "x"}']) {
      const { settingsPath, opts } = setup(null);
      Bun.spawnSync(["mkdir", "-p", join(settingsPath, "..")]);
      writeFileSync(settingsPath, bad);
      expect(() => planInstall(opts)).toThrow(InstallerError);
      expect(read(settingsPath)).toBe(bad);
    }
  });

  test("missing settings file: install creates it; uninstall then removes only ours", () => {
    const { settingsPath, opts } = setup(null);
    expect(planUninstall(opts).changes).toEqual([]);
    const plan = planInstall(opts);
    expect(plan.changes.find((c) => c.path === settingsPath)?.before).toBeNull();
    const res = applyPlan(plan);
    expect(res.backups).toEqual([]);
    const s = JSON.parse(read(settingsPath));
    expect(Object.keys(s.hooks)).toEqual(HOOK_EVENTS.map((e) => e.event));
    uninstall(opts);
    expect(read(settingsPath)).toBe("{}\n");
  });

  test("plain settings (no hooks, no statusLine) round-trips exactly", () => {
    const { settingsPath, ccxHome, opts } = setup("plain-settings.json");
    const orig = read(settingsPath);
    install(opts);
    expect(JSON.parse(read(join(ccxHome, STASH_JSON))).original).toBeNull();
    expect(existsSync(join(ccxHome, STASH_CMD))).toBe(false);
    uninstall(opts);
    expect(read(settingsPath)).toBe(orig);
  });

  test("tab indentation is preserved", () => {
    const { settingsPath, opts } = setup("tab-indented-settings.json");
    install(opts);
    expect(read(settingsPath)).toStartWith('{\n\t"model": "opus",\n\t"hooks": {\n\t\t"SessionStart"');
  });

  test("symlinked settings.json: the link stays a link, its target is updated", () => {
    const { dir, opts } = setup("orca-settings.json");
    const link = join(dir, "link-settings.json");
    symlinkSync(opts.settingsPath, link);
    install({ ...opts, settingsPath: link });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(opts.settingsPath)).toContain(MANAGED_MARKER);
  });

  test("file mode is preserved", () => {
    const { settingsPath, opts } = setup("orca-settings.json");
    Bun.spawnSync(["chmod", "600", settingsPath]);
    install(opts);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  });

  test("refuses to apply if the file changed after planning", () => {
    const { settingsPath, opts } = setup("orca-settings.json");
    const plan = planInstall(opts);
    writeFileSync(settingsPath, read(settingsPath).replace('"opus"', '"sonnet"'));
    expect(() => applyPlan(plan)).toThrow(/changed since the plan/);
  });

  test("statusline stash belonging to another settings file blocks a second wrap", () => {
    const a = setup("orca-settings.json");
    install(a.opts);
    const otherSettings = join(a.dir, "project-settings.json");
    copyFileSync(join(FIXTURES, "orca-settings.json"), otherSettings);
    expect(() => planInstall({ ...a.opts, settingsPath: otherSettings })).toThrow(/already wrapped/);
    // --no-statusline still works there
    install({ ...a.opts, settingsPath: otherSettings, statusline: false });
    expect(JSON.parse(read(otherSettings)).statusLine.command).toBe("bash ~/.claude/statusline.sh");
  });

  test("--no-statusline leaves statusLine and stash alone", () => {
    const { settingsPath, ccxHome, opts } = setup("orca-settings.json");
    install({ ...opts, statusline: false });
    expect(JSON.parse(read(settingsPath)).statusLine.command).toBe("bash ~/.claude/statusline.sh");
    expect(existsSync(ccxHome)).toBe(false);
  });

  test("a CCX_HOME created by the installer is private (0700); the stash is 0600", () => {
    const { ccxHome, opts } = setup("orca-settings.json");
    install(opts);
    expect(statSync(ccxHome).mode & 0o777).toBe(0o700);
    expect(statSync(join(ccxHome, STASH_JSON)).mode & 0o777).toBe(0o600);
    expect(statSync(join(ccxHome, STASH_CMD)).mode & 0o777).toBe(0o600);
  });

  test("non-default CCX_HOME is pinned into the commands", () => {
    const { settingsPath, ccxHome, opts } = setup("plain-settings.json");
    install(opts);
    const s = JSON.parse(read(settingsPath));
    expect(s.hooks.Stop[0].hooks[0].command).toContain(`] || CCX_HOME=${ccxHome} exec /bin/dash `);
  });
});

describe("CLAUDE.md line", () => {
  test("appended once with a marker, idempotent, removed exactly", () => {
    const { dir, opts } = setup("plain-settings.json");
    const md = join(dir, "CLAUDE.md");
    const orig = "# Me\n\nSome rules.\n";
    writeFileSync(md, orig);
    const o = { ...opts, claudeMdPath: md };
    install(o);
    const once = read(md);
    expect(once).toBe(`${orig}\n<!-- ccx:begin rename-thread -->\n${CLAUDE_MD_LINE}\n<!-- ccx:end rename-thread -->\n`);
    install(o);
    expect(read(md)).toBe(once);
    uninstall(o);
    expect(read(md)).toBe(orig);
  });

  test("missing CLAUDE.md is created, and removed again on uninstall", () => {
    const { dir, opts } = setup("plain-settings.json");
    const md = join(dir, "new", "CLAUDE.md");
    install({ ...opts, claudeMdPath: md });
    expect(read(md)).toContain(CLAUDE_MD_LINE);
    uninstall({ ...opts, claudeMdPath: md });
    expect(existsSync(md)).toBe(false);
  });
});

describe("CLI", () => {
  const cli = async (args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      args,
      (s) => (out += s),
      (s) => (err += s),
    );
    return { code, out, err };
  };

  test("default is a dry run that prints a unified diff and writes nothing", async () => {
    const { dir, settingsPath, ccxHome } = setup("orca-settings.json");
    const orig = read(settingsPath);
    const r = await cli(["install", "--settings", settingsPath, "--ccx-home", ccxHome, "--bin-dir", BIN]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`--- a${settingsPath}`);
    expect(r.out).toContain(`+++ b${settingsPath}`);
    expect(r.out).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
    expect(r.out).toMatch(/^-\s+"command": "bash ~\/\.claude\/statusline\.sh",$/m);
    expect(r.out).toContain("dry run");
    expect(read(settingsPath)).toBe(orig);
    expect(userFiles(join(dir, "claude"))).toEqual(["settings.json"]);
    expect(existsSync(ccxHome)).toBe(false);
  });

  test("--apply, then status, then uninstall --apply", async () => {
    const { settingsPath, ccxHome } = setup("orca-settings.json");
    const orig = read(settingsPath);
    const common = ["--settings", settingsPath, "--ccx-home", ccxHome, "--bin-dir", BIN];
    expect((await cli(["install", ...common, "--apply"])).code).toBe(0);
    const st = await cli(["status", ...common]);
    expect(st.out).toContain("ok       PreToolUse");
    expect(st.out).toContain("statusline: wrapped");
    expect((await cli(["install", ...common])).out).toContain("already installed");
    expect((await cli(["uninstall", ...common, "--apply"])).code).toBe(0);
    expect(read(settingsPath)).toBe(orig);
  });

  test("malformed settings: exit 1 with a message", async () => {
    const { settingsPath, ccxHome } = setup("malformed-settings.json");
    const r = await cli(["install", "--settings", settingsPath, "--ccx-home", ccxHome, "--apply"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not valid JSON");
  });

  test("usage errors: exit 2", async () => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(["frobnicate"])).code).toBe(2);
    expect((await cli(["install", "--settings"])).code).toBe(2);
    expect((await cli(["install", "--bogus"])).code).toBe(2);
  });

  test("bin/ccx-install launcher works", async () => {
    const { settingsPath, ccxHome } = setup("plain-settings.json");
    const r = await run([join(BIN, "ccx-install"), "status", "--settings", settingsPath, "--ccx-home", ccxHome], {
      env: { PATH: basePath, HOME: ccxHome },
    });
    expect(r.code).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toContain("missing  SessionStart");
  });
});

describe("end to end: installed commands really run", () => {
  test("hook + statusline commands from settings.json reach the daemon via sh -c", async () => {
    const daemon = mockDaemon();
    try {
      const { settingsPath, ccxHome, opts } = setup("orca-settings.json");
      install(opts);
      writeFileSync(join(ccxHome, "token"), TOKEN, { mode: 0o600 });
      const s = JSON.parse(read(settingsPath));
      const env = { PATH: basePath, HOME: "/nonexistent", CCX_DAEMON_URL: daemon.url, CCX_THREAD_ID: "t_e2e" };
      const hookCmd = s.hooks.Stop.at(-1).hooks[0].command;
      const r = await run(["/bin/sh", "-c", hookCmd], { stdin: '{"hook_event_name":"Stop"}', env });
      expect(r.code).toBe(0);
      expect(r.stdout.length).toBe(0);
      expect(daemon.requests.at(-1)?.path).toBe("/v1/hooks/Stop");
      // statusline: original is `bash ~/.claude/statusline.sh` which does not exist under this HOME;
      // swap the stashed command for a fixture to check passthrough end to end.
      writeFileSync(join(ccxHome, STASH_CMD), "tr a-z A-Z\n");
      const sl = await run(["/bin/sh", "-c", s.statusLine.command], { stdin: '{"model":"x"}', env });
      expect(new TextDecoder().decode(sl.stdout)).toBe('{"MODEL":"X"}');
      expect(await daemon.waitFor(2)).toBe(true);
      expect(daemon.requests.at(-1)?.path).toBe("/v1/statusline");
    } finally {
      daemon.stop();
    }
  });
});

test("status reports missing / outdated", () => {
  const { opts } = setup("orca-settings.json");
  expect(getStatus(opts).events.every((e) => !e.installed)).toBe(true);
  install(opts);
  expect(getStatus({ ...opts, binDir: "/elsewhere" }).events.every((e) => e.installed && !e.current)).toBe(true);
});

test("hooks written by an older version (no guard) still count as current, and install upgrades them", () => {
  const { settingsPath, opts } = setup("orca-settings.json");
  install(opts);
  const text = read(settingsPath);
  const old = text.replace(/\[ ! -r (\S+) \] \|\| (CCX_HOME=\S+ )?exec /g, "$2");
  expect(old).not.toBe(text);
  expect(old).toContain(`CCX_HOME=${opts.ccxHome} /bin/dash ${BIN}/ccx-hook Stop ${MANAGED_MARKER}`);
  writeFileSync(settingsPath, old);
  expect(getStatus(opts).events.every((e) => e.installed && e.current)).toBe(true);
  install(opts);
  const s = JSON.parse(read(settingsPath));
  for (const spec of HOOK_EVENTS) {
    const commands = (s.hooks[spec.event] as { hooks: { command: string }[] }[]).flatMap((g) => g.hooks);
    const ours = commands.filter((h) => h.command.endsWith(MANAGED_MARKER));
    expect(ours).toHaveLength(1);
    expect(ours[0]?.command).toStartWith("[ ! -r ");
  }
  uninstall(opts);
  expect(read(settingsPath)).not.toContain(MANAGED_MARKER);
});

test("a hook or statusline whose script is gone exits 0 and prints nothing", async () => {
  const { settingsPath, opts } = setup("orca-settings.json", { binDir: "/nonexistent/ccx dir/bin" });
  install(opts);
  const s = JSON.parse(read(settingsPath));
  const ours = [
    ...HOOK_EVENTS.map((spec) => s.hooks[spec.event].at(-1).hooks[0].command as string),
    s.statusLine.command as string,
  ];
  for (const sh of ["/bin/sh", "/bin/dash"].filter((x) => existsSync(x))) {
    for (const command of ours) {
      const r = await run([sh, "-c", command], { stdin: "{}", env: { PATH: basePath, HOME: opts.ccxHome } });
      expect({ command, code: r.code, out: r.stdout.length + r.stderr.length }).toEqual({ command, code: 0, out: 0 });
    }
  }
});

describe("registrations (SPEC §4.2 as amended, Q7, D15)", () => {
  test("HOOK_EVENTS mirror HOOK_REGISTRATIONS from @ccx/protocol", () => {
    expect(HOOK_EVENTS.map((e) => e.event)).toEqual(HOOK_REGISTRATIONS.map((r) => r.event));
    expect(HOOK_EVENTS.map((e): string => e.event).sort()).toEqual(
      [
        "Notification",
        "PermissionRequest",
        "PostCompact",
        "PostToolUse",
        "PreCompact",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "SubagentStart",
        "SubagentStop",
        "UserPromptSubmit",
      ].sort(),
    );
  });

  test("tool matchers are Agent|Task|Bash; PermissionRequest is * with timeout 600 and the blocking script", () => {
    const { settingsPath, opts } = setup("plain-settings.json");
    install(opts);
    const s = JSON.parse(read(settingsPath));
    expect(s.hooks.PreToolUse[0].matcher).toBe("Agent|Task|Bash");
    expect(s.hooks.PostToolUse[0].matcher).toBe("Agent|Task|Bash");
    expect(s.hooks.PermissionRequest[0].matcher).toBe("*");
    expect(s.hooks.PermissionRequest[0].hooks[0].timeout).toBe(PERMISSION_HOOK_TIMEOUT_SEC);
    expect(PERMISSION_HOOK_TIMEOUT_SEC).toBe(600);
    expect(s.hooks.PermissionRequest[0].hooks[0].command).toContain("ccx-permission-hook");
    expect(s.hooks.Stop[0].hooks[0].timeout).toBe(HOOK_TIMEOUT_S);
    expect(s.hooks.SessionStart[0].matcher).toBeUndefined();
  });

  test("an old install (matcher *, no PermissionRequest) is upgraded in place", () => {
    const { settingsPath, opts } = setup("plain-settings.json");
    install(opts);
    const s = JSON.parse(read(settingsPath));
    s.hooks.PreToolUse[0].matcher = "*";
    delete s.hooks.PermissionRequest;
    writeFileSync(settingsPath, `${JSON.stringify(s, null, 2)}\n`);
    expect(getStatus(opts).events.find((e) => e.event === "PreToolUse")?.current).toBe(false);
    install(opts);
    const after = JSON.parse(read(settingsPath));
    expect(after.hooks.PreToolUse).toHaveLength(1);
    expect(after.hooks.PreToolUse[0].matcher).toBe("Agent|Task|Bash");
    expect(after.hooks.PermissionRequest).toHaveLength(1);
    expect(getStatus(opts).events.every((e) => e.current)).toBe(true);
  });

  test("ccx never writes permission-mode, allow rules or trust flags (Q9, Q12, Q13, 0002 D15)", () => {
    const { settingsPath, opts } = setup("plain-settings.json");
    install({ ...opts, mcp: { bun: "/usr/local/bin/bun", entry: "/x/packages/mcp/src/index.ts" } });
    const text = read(settingsPath);
    expect(JSON.parse(text).permissions).toEqual({ allow: ["Bash(ls:*)"] }); // the fixture's, untouched
    expect(text).not.toContain("defaultMode");
    expect(text).not.toContain("mcp__ccx");
    expect(text).not.toContain("mcpServers");
  });

  test("the CLAUDE.md line is conditional on the tool being available (Q14)", () => {
    expect(CLAUDE_MD_LINE).toBe(
      "If the `rename_thread` tool is available, call it with a short title after you understand the task.",
    );
  });
});

describe("MCP config ($CCX_HOME/mcp.json for --mcp-config)", () => {
  const spec = { bun: "/opt/homebrew/bin/bun", entry: "/repo/packages/mcp/src/index.ts" };

  test("written 0600 with the ccx stdio server, no token, no env; idempotent; removed on uninstall", () => {
    const { ccxHome, opts } = setup("plain-settings.json");
    const o = { ...opts, mcp: spec };
    install(o);
    const path = mcpConfigPath(ccxHome);
    expect(path).toBe(join(ccxHome, MCP_CONFIG_FILE));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(read(path))).toEqual({
      mcpServers: {
        ccx: {
          command: "/opt/homebrew/bin/bun",
          args: ["--cwd=/repo/packages/mcp", "--no-env-file", "run", "/repo/packages/mcp/src/index.ts"],
        },
      },
    });
    expect(read(path)).toBe(renderMcpConfig(spec));
    expect(getStatus(o).mcpConfig).toBe("current");
    expect(getStatus({ ...o, mcp: { ...spec, bun: "/other/bun" } }).mcpConfig).toBe("outdated");
    expect(planInstall(o).changes).toEqual([]);
    // Without MCP in the uninstall (the daemon owns the file then), it stays.
    uninstall(opts);
    expect(existsSync(path)).toBe(true);
    uninstall(o);
    expect(existsSync(path)).toBe(false);
    expect(getStatus(opts).mcpConfig).toBe("missing");
  });

  test("uninstall leaves an mcp.json that holds other servers", () => {
    const { ccxHome, opts } = setup("plain-settings.json");
    Bun.spawnSync(["mkdir", "-p", ccxHome]);
    const foreign = JSON.stringify({ mcpServers: { ccx: {}, other: {} } });
    writeFileSync(mcpConfigPath(ccxHome), foreign);
    const plan = planUninstall({ ...opts, mcp: spec });
    expect(plan.notes.join("\n")).toContain("leaving it alone");
    applyPlan(plan);
    expect(read(mcpConfigPath(ccxHome))).toBe(foreign);
  });
});

describe("--harden (ADR 0002 H6, opt-in)", () => {
  test("adds Read/Edit deny rules for $CCX_HOME, keeps the user's rules, uninstall restores exactly", () => {
    const { settingsPath, ccxHome, opts } = setup("plain-settings.json");
    const s = JSON.parse(read(settingsPath));
    s.permissions = { deny: ["Bash(rm:*)", `Read(/${ccxHome}/**)`] };
    writeFileSync(settingsPath, `${JSON.stringify(s, null, 2)}\n`);
    const orig = read(settingsPath);
    const o = { ...opts, harden: true };
    install(o);
    const after = JSON.parse(read(settingsPath));
    expect(after.permissions.deny).toEqual(["Bash(rm:*)", `Read(/${ccxHome}/**)`, `Edit(/${ccxHome}/**)`]);
    expect(hardenRules(ccxHome)).toEqual([`Read(/${ccxHome}/**)`, `Edit(/${ccxHome}/**)`]);
    expect(getStatus(o).hardened).toBe(true);
    expect(planInstall(o).changes).toEqual([]);
    // The user's pre-existing Read rule is not ours and survives uninstall.
    uninstall(opts);
    expect(read(settingsPath)).toBe(orig);
    expect(existsSync(join(ccxHome, HARDEN_STASH))).toBe(false);
  });

  test("creates and removes permissions / deny when there were none", () => {
    for (const text of [read(join(FIXTURES, "plain-settings.json")), '{\n\t"model": "opus"\n}\n']) {
      const { settingsPath, opts } = setup("plain-settings.json");
      writeFileSync(settingsPath, text);
      const orig = read(settingsPath);
      install({ ...opts, harden: true });
      expect(JSON.parse(read(settingsPath)).permissions.deny).toHaveLength(2);
      uninstall(opts);
      expect(read(settingsPath)).toBe(orig);
    }
  });

  test("off by default", () => {
    const { settingsPath, opts } = setup("plain-settings.json");
    install(opts);
    expect(JSON.parse(read(settingsPath)).permissions.deny).toBeUndefined();
    expect(getStatus(opts).hardened).toBe(false);
  });
});
