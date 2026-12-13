// Hooks for daemon-launched claude (`--settings` + CCX_LAUNCH_HOOKS): exactly one copy of each ccx hook
// reaches the daemon, whether or not ccx is also installed globally (docs/architecture/daemon.md).
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOOK_REGISTRATIONS, LAUNCH_HOOK_ARG, LAUNCH_HOOKS_ENV, LAUNCH_SETTINGS_FILE } from "@ccx/protocol";
import {
  applyPlan,
  HOOK_EVENTS,
  hookCommand,
  launchHookCommand,
  launchSettingsPath,
  planInstall,
  renderLaunchSettings,
  resolveOptions,
} from "../src/installer";
import { BIN, basePath, mockDaemon, run, SHELLS, tempHome } from "./helpers";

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
    expect(Object.keys(parsed)).toEqual(["hooks"]); // never a statusLine: it would replace the user's
    expect(Object.keys(parsed.hooks).sort()).toEqual(HOOK_REGISTRATIONS.map((r) => r.event).sort());
    for (const spec of HOOK_EVENTS) {
      const [group] = parsed.hooks[spec.event] ?? [];
      expect(group?.matcher).toBe(spec.matcher);
      expect(group?.hooks).toEqual([
        { type: "command", command: launchHookCommand(opts, spec.event), timeout: spec.timeout },
      ]);
    }
  });

  test("launch commands carry the marker and never equal the globally installed command", () => {
    for (const spec of HOOK_EVENTS) {
      const cmd = launchHookCommand(opts, spec.event);
      expect(cmd.endsWith(LAUNCH_HOOK_ARG)).toBe(true);
      expect(cmd).not.toBe(hookCommand(opts, spec.event));
    }
    expect(launchHookCommand(opts, "PermissionRequest")).toBe(`/bin/sh ${PERMISSION_HOOK} ${LAUNCH_HOOK_ARG}`);
    expect(launchHookCommand(opts, "Stop")).toBe(`/bin/sh ${HOOK} Stop ${LAUNCH_HOOK_ARG}`);
    expect(launchSettingsPath("/h")).toBe(`/h/${LAUNCH_SETTINGS_FILE}`);
  });
});

type Settings = { hooks: Record<string, { hooks: { command: string }[] }[]> };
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
