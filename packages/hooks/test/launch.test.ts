// Hooks for daemon-launched claude (`--settings` + CCX_LAUNCH_HOOKS): exactly one copy of each ccx hook
// reaches the daemon, whether or not ccx is also installed globally (docs/architecture/daemon.md).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_REGISTRATIONS, LAUNCH_HOOK_ARG, LAUNCH_HOOKS_ENV, LAUNCH_SETTINGS_FILE } from "@ccx/protocol";
import {
  applyPlan,
  ensureHookScripts,
  HOOK_EVENTS,
  hookCommand,
  LAUNCH_STATUSLINE_CMD,
  launchHookCommand,
  launchSettingsPath,
  launchStatusline,
  launchStatuslineCommand,
  MANAGED_MARKER,
  planInstall,
  renderLaunchSettings,
  resolveOptions,
} from "../src/installer";
import { BIN, basePath, mockDaemon, must, RELAYS, run, SHELLS, tempHome } from "./helpers";

const HOOK = join(BIN, "ccx-hook");
const PERMISSION_HOOK = join(BIN, "ccx-permission-hook");
const payload = JSON.stringify({ session_id: "11111111-2222-3333-4444-555555555555", tool_name: "Bash" });

const daemon = mockDaemon();
const home = tempHome();
afterAll(() => {
  daemon.stop();
  home.cleanup();
});

const env = (extra: Record<string, string | undefined> = {}) => ({
  PATH: basePath,
  HOME: home.dir,
  CCX_HOME: home.dir,
  CCX_DAEMON_URL: daemon.url,
  CCX_THREAD_ID: "thr_launch-1",
  ...extra,
});

for (const sh of SHELLS) {
  describe(`launch-injected hooks under ${sh}`, () => {
    test("in a ccx-launched claude the global copy stands down and the --settings copy reports", async () => {
      const launched = env({ [LAUNCH_HOOKS_ENV]: "1" });
      let n = daemon.requests.length;
      const global = await run([sh, HOOK, "Stop"], { stdin: payload, env: launched });
      expect(global.code).toBe(0);
      expect(global.stdout.length + global.stderr.length).toBe(0);
      expect(daemon.requests.length).toBe(n);

      const injected = await run([sh, HOOK, "Stop", LAUNCH_HOOK_ARG], { stdin: payload, env: launched });
      expect(injected.code).toBe(0);
      expect(daemon.requests.length).toBe(n + 1);
      expect(daemon.requests.at(-1)?.path).toBe("/v1/hooks/Stop");

      // A plain-terminal claude (no marker env): the global install reports as before.
      n = daemon.requests.length;
      await run([sh, HOOK, "Stop"], { stdin: payload, env: env() });
      expect(daemon.requests.length).toBe(n + 1);
    });

    test("the global permission hook stands down in a ccx-launched claude (no output, nothing sent)", async () => {
      const n = daemon.requests.length;
      const r = await run([sh, PERMISSION_HOOK], { stdin: payload, env: env({ [LAUNCH_HOOKS_ENV]: "1" }) });
      expect(r.code).toBe(0);
      expect(r.stdout.length).toBe(0);
      expect(daemon.requests.length).toBe(n);
    });
  });
}

describe("renderLaunchSettings", () => {
  const opts = resolveOptions({ binDir: BIN, shell: "/bin/sh", ccxHome: home.dir, settingsPath: "/tmp/x.json" });

  test("one group per HOOK_REGISTRATIONS entry, same matchers and timeouts as the installer", () => {
    const parsed = JSON.parse(renderLaunchSettings(opts)) as {
      hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]>;
    };
    expect(Object.keys(parsed)).toEqual(["hooks"]); // a statusLine only when launchStatusline gives one
    expect(Object.keys(parsed.hooks).sort()).toEqual(HOOK_REGISTRATIONS.map((r) => r.event).sort());
    for (const spec of HOOK_EVENTS) {
      const [group] = parsed.hooks[spec.event] ?? [];
      expect(group?.matcher).toBe(spec.matcher);
      expect(group?.hooks).toEqual([
        { type: "command", command: launchHookCommand(opts, spec.event), timeout: spec.timeout },
      ]);
    }
  });

  test("the live text hook is there only when asked for, and never in what `ccx install` writes", () => {
    const hooks = JSON.parse(renderLaunchSettings(opts, undefined, true)).hooks;
    expect(hooks.MessageDisplay).toEqual([
      {
        hooks: [
          {
            type: "command",
            command: `[ ! -r ${HOOK} ] || exec /bin/sh ${HOOK} MessageDisplay ${LAUNCH_HOOK_ARG}`,
            timeout: 2,
          },
        ],
      },
    ]);
    expect(JSON.parse(renderLaunchSettings(opts)).hooks.MessageDisplay).toBeUndefined();
    expect(HOOK_EVENTS.map((e) => e.event)).not.toContain("MessageDisplay");
  });

  test("so is the hook of a turn that an API error ended: an older claude may not know the event", () => {
    const hooks = JSON.parse(renderLaunchSettings(opts, undefined, true)).hooks;
    expect(hooks.StopFailure).toEqual([
      { hooks: [{ type: "command", command: launchHookCommand(opts, "StopFailure"), timeout: 5 }] },
    ]);
    expect(JSON.parse(renderLaunchSettings(opts)).hooks.StopFailure).toBeUndefined();
    expect(HOOK_EVENTS.map((e) => e.event)).not.toContain("StopFailure");
  });

  test("launch commands carry the marker and never equal the globally installed command", () => {
    for (const spec of HOOK_EVENTS) {
      const cmd = launchHookCommand(opts, spec.event);
      expect(cmd.endsWith(LAUNCH_HOOK_ARG)).toBe(true);
      expect(cmd).not.toBe(hookCommand(opts, spec.event));
    }
    expect(launchHookCommand(opts, "PermissionRequest")).toBe(
      `[ ! -r ${PERMISSION_HOOK} ] || exec /bin/sh ${PERMISSION_HOOK} ${LAUNCH_HOOK_ARG}`,
    );
    expect(launchHookCommand(opts, "Stop")).toBe(`[ ! -r ${HOOK} ] || exec /bin/sh ${HOOK} Stop ${LAUNCH_HOOK_ARG}`);
    expect(launchSettingsPath("/h")).toBe(`/h/${LAUNCH_SETTINGS_FILE}`);
  });

  test.skipIf(!RELAYS)(
    "with perl the hooks and the statusline start ccx-relay at once; the permission hook stays a script",
    async () => {
      const perl = { ...opts, perl: "/usr/bin/perl" };
      const relay = `[ ! -r ${BIN}/ccx-relay ] || PERL_BADLANG=0 exec /usr/bin/perl -t ${BIN}/ccx-relay`;
      expect(launchHookCommand(perl, "Stop")).toBe(`${relay} Stop ${LAUNCH_HOOK_ARG}`);
      expect(launchStatuslineCommand(perl)).toBe(`${relay} --statusline ${LAUNCH_HOOK_ARG}`);
      expect(launchHookCommand(perl, "PermissionRequest")).toBe(launchHookCommand(opts, "PermissionRequest"));
      for (const [command, path] of [
        [launchHookCommand(perl, "Stop"), "/v1/hooks/Stop"],
        [launchStatuslineCommand(perl), "/v1/statusline"],
      ] as const) {
        const n = daemon.requests.length;
        const r = await run(["/bin/sh", "-c", command], { stdin: payload, env: env({ [LAUNCH_HOOKS_ENV]: "1" }) });
        expect([r.code, r.stdout.length, r.stderr.length]).toEqual([0, 0, 0]);
        expect(await daemon.waitFor(n + 1)).toBe(true);
        expect(daemon.requests.at(-1)?.path).toBe(path);
        expect(daemon.requests.at(-1)?.headers["x-ccx-claude-pid"]).toBe(String(process.pid));
      }
    },
  );

  test.skipIf(!RELAYS)(
    "a claude that knows `args` starts ccx-relay without a shell, also from a path with a space",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "ccx hooks "));
      try {
        ensureHookScripts(dir);
        const perl = { ...opts, binDir: dir, perl: "/usr/bin/perl" };
        const { hooks } = JSON.parse(renderLaunchSettings(perl, undefined, true)) as Settings;
        expect(hooks.PermissionRequest?.[0]?.hooks[0]?.command).toBe(launchHookCommand(perl, "PermissionRequest"));
        expect(hooks.PermissionRequest?.[0]?.hooks[0]?.args).toBeUndefined();
        for (const event of Object.keys(hooks).filter((e) => e !== "PermissionRequest")) {
          const hook = must(hooks[event]?.[0]?.hooks[0]);
          expect(hook).toMatchObject({ command: join(dir, "ccx-relay"), args: [event, LAUNCH_HOOK_ARG] });
          const n = daemon.requests.length;
          const r = await run([hook.command, ...must(hook.args)], {
            stdin: payload,
            env: env({ [LAUNCH_HOOKS_ENV]: "1" }),
          });
          expect([r.code, r.stdout.length, r.stderr.length]).toEqual([0, 0, 0]);
          expect(daemon.requests.length).toBe(n + 1);
          expect(daemon.requests.at(-1)?.path).toBe(`/v1/hooks/${event}`);
          expect(daemon.requests.at(-1)?.headers["x-ccx-claude-pid"]).toBe(String(process.pid));
        }
        // Older claudes, and a Mac without perl: through a shell, as before.
        expect(renderLaunchSettings(perl)).not.toContain('"args"');
        expect(renderLaunchSettings({ ...perl, perl: null }, undefined, true)).not.toContain('"args"');
        // A claude that ignores `args`: the command alone does nothing.
        const n = daemon.requests.length;
        const alone = await run([join(dir, "ccx-relay")], { stdin: payload, env: env() });
        expect([alone.code, alone.stdout.length, alone.stderr.length]).toEqual([0, 0, 0]);
        expect(daemon.requests.length).toBe(n);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("with the scripts gone (an uninstall, a deleted checkout) every command exits 0 and prints nothing", async () => {
    const gone = { binDir: "/nonexistent/ccx dir/bin", shell: "/bin/dash" };
    const commands = [gone, { ...gone, perl: "/usr/bin/perl" }].flatMap((o) => {
      const parsed = JSON.parse(renderLaunchSettings(o, undefined, !("perl" in o))) as Settings;
      return [...Object.keys(parsed.hooks).flatMap((event) => commandsOf(parsed, event)), launchStatuslineCommand(o)];
    });
    for (const command of commands) {
      const r = await run(["/bin/sh", "-c", command], { stdin: payload, env: env({ [LAUNCH_HOOKS_ENV]: "1" }) });
      expect({ command, code: r.code, out: r.stdout.length + r.stderr.length }).toEqual({ command, code: 0, out: 0 });
    }
  });
});

type Settings = { hooks: Record<string, { hooks: { command: string; args?: string[] }[] }[]> };
const commandsOf = (settings: Settings, event: string) =>
  (settings.hooks[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));

test("global install + launch settings: every event reaches the daemon exactly once (D34 merge)", async () => {
  // A real `ccx install` into a temp settings file, plus the daemon's --settings file. Claude Code runs the
  // union of both (VERIFIED merge, ADR 0001 §3.10); simulate that by running every command of an event.
  const settingsPath = join(home.dir, "settings.json");
  const opts = resolveOptions({ binDir: BIN, shell: "/bin/sh", ccxHome: home.dir, settingsPath, statusline: false });
  applyPlan(planInstall(opts));
  const global = JSON.parse(readFileSync(settingsPath, "utf8")) as Settings;
  const launch = JSON.parse(renderLaunchSettings(opts)) as Settings;
  const fire = async (event: string, cmds: string[], extra: Record<string, string>) => {
    const before = daemon.requests.length;
    for (const cmd of cmds) {
      await run(["/bin/sh", "-c", cmd], { stdin: payload, env: env({ ...extra, CCX_DAEMON_URL: daemon.url }) });
    }
    return daemon.requests.slice(before).filter((r) => r.path === `/v1/hooks/${event}`).length;
  };
  for (const event of ["SessionStart", "PreToolUse", "Stop"]) {
    const both = [...commandsOf(global, event), ...commandsOf(launch, event)];
    expect(both).toHaveLength(2);
    // ccx-launched claude: marker env set by the daemon.
    expect(await fire(event, both, { [LAUNCH_HOOKS_ENV]: "1" })).toBe(1);
    // Plain-terminal claude: no --settings, no marker; the global install reports.
    expect(await fire(event, commandsOf(global, event), {})).toBe(1);
  }
  // ccx-launched claude without a global install: only the --settings copy exists and reports.
  expect(await fire("Stop", commandsOf(launch, "Stop"), { [LAUNCH_HOOKS_ENV]: "1" })).toBe(1);
});

describe("launch statusline: the relay runs the user's own statusLine", () => {
  const opts = resolveOptions({ binDir: BIN, shell: "/bin/sh", ccxHome: home.dir, settingsPath: "/tmp/x.json" });
  const relay = launchStatuslineCommand(opts);

  test("a custom command: the relay takes its place, keeps its other fields, and remembers the command", () => {
    const user = { theme: "dark", statusLine: { type: "command", command: "~/.claude/my-line.sh", padding: 0 } };
    const r = launchStatusline(opts, user);
    expect(r.statusLine).toEqual({ type: "command", command: relay, padding: 0 });
    expect(r.originalCommand).toBe("~/.claude/my-line.sh");
    const script = join(BIN, "ccx-statusline");
    expect(relay).toBe(`[ ! -r ${script} ] || exec /bin/sh ${script} ${LAUNCH_HOOK_ARG}`);
    const rendered = JSON.parse(renderLaunchSettings(opts, r.statusLine)) as { statusLine: unknown; hooks: unknown };
    expect(rendered.statusLine).toEqual(r.statusLine);
    expect(rendered.hooks).toBeDefined();
  });

  test("already the ccx wrapper (`ccx install`): left alone, it relays already", () => {
    const user = { statusLine: { type: "command", command: `/bin/sh /x/ccx-statusline ${MANAGED_MARKER}` } };
    expect(launchStatusline(opts, user)).toEqual({ originalCommand: null, managed: true });
  });

  test("no statusLine: relay only (prints nothing); anything unexpected: left alone", () => {
    expect(launchStatusline(opts, {})).toEqual({
      statusLine: { type: "command", command: relay },
      originalCommand: null,
    });
    expect(launchStatusline(opts, undefined)).toEqual({
      statusLine: { type: "command", command: relay },
      originalCommand: null,
    });
    expect(launchStatusline(opts, { statusLine: { type: "widget", items: [] } })).toEqual({ originalCommand: null });
    expect(launchStatusline(opts, { statusLine: "echo hi" })).toEqual({ originalCommand: null });
  });

  test("end to end: the --settings statusLine prints what the user's command prints, and relays", async () => {
    const original = `printf 'ctx %s' "$(cat | tr -d '{}"')"; echo " ok"`;
    const { statusLine } = launchStatusline(opts, { statusLine: { type: "command", command: original } });
    writeFileSync(join(home.dir, LAUNCH_STATUSLINE_CMD), `${original}\n`);
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12 } } });
    const direct = await run(["/bin/sh", "-c", original], { stdin: input, env: env() });
    const before = daemon.requests.length;
    const command = (statusLine as { command: string }).command;
    const wrapped = await run(["/bin/sh", "-c", command], {
      stdin: input,
      env: env({ CCX_DAEMON_URL: daemon.url, [LAUNCH_HOOKS_ENV]: "1" }),
    });
    expect(new TextDecoder().decode(wrapped.stdout)).toBe(new TextDecoder().decode(direct.stdout));
    expect(wrapped.code).toBe(direct.code);
    expect(await daemon.waitFor(before + 1)).toBe(true);
    const req = daemon.requests.at(-1);
    expect(req?.path).toBe("/v1/statusline");
    expect(new TextDecoder().decode(req?.body)).toBe(input);
  });
});
