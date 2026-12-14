/** `ccx setup` / `ccx setup --uninstall` (install/setup.ts) and `ccx mcp` (the stdio MCP server, D33). */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parsePort, resolvePaths } from "../config";
import { defaultExec } from "../install/doctor";
import { currentSource, runSetup, runUninstall, type SetupReport, type UninstallReport } from "../install/setup";
import { DAEMON_BUILD, DAEMON_VERSION } from "../version";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { EXIT } from "./errors";

export const SETUP_USAGE = `usage: ccx setup [--json] [--no-start] [--global-hooks] [--bin-dir <dir>] [--app-bundle-id <id>]
       ccx setup --uninstall [--json] [--bin-dir <dir>]

  Installs (or upgrades) ccx for this user, idempotently; the macOS app runs it silently on first launch:
  $CCX_HOME/bin/ccx (this binary), the hook scripts, a \`ccx\` command on PATH, and the LaunchAgent
  ${"dev.ccx.daemon"} (loaded, or restarted when the binary or its version changed). Waits until the daemon answers.

  --no-start        write the files but do not load/restart the LaunchAgent
  --global-hooks    also add ccx's hooks to Claude Code's user settings (sessions started outside ccx)
  --bin-dir <dir>   where to link the \`ccx\` command (default: ~/.local/bin, /usr/local/bin, /opt/homebrew/bin)
  --app-bundle-id <id>
                    the app this daemon belongs to (LaunchAgent AssociatedBundleIdentifiers, so macOS privacy
                    prompts name the app). Default: $CCX_APP_BUNDLE_ID, else the .app containing this binary
  --uninstall       unload and remove all of the above (keeps $CCX_HOME data, tmux and claude sessions)
  --json            print the report as JSON (exit code 0 when ok)`;

export async function setupCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {
    json: "boolean",
    "no-start": "boolean",
    "global-hooks": "boolean",
    "bin-dir": "string",
    "app-bundle-id": "string",
    uninstall: "boolean",
  });
  if (boolFlag(args, "help")) {
    ctx.io.out(SETUP_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 0, "ccx setup [--uninstall]");
  const home = ctx.env.HOME || homedir();
  const ccxHome = resolvePaths(ctx.env).home;
  const binDirFlag = stringFlag(args, "bin-dir");
  const binDir = binDirFlag ? resolve(ctx.cwd, binDirFlag) : undefined;
  const uid = ctx.uid ?? process.getuid?.() ?? 0;
  const platform = ctx.platform ?? process.platform;
  const exec = ctx.exec ?? defaultExec;
  const json = boolFlag(args, "json");
  const appBundleId = stringFlag(args, "app-bundle-id") || ctx.env.CCX_APP_BUNDLE_ID || undefined;

  if (boolFlag(args, "uninstall")) {
    const res = await runUninstall({ home, ccxHome, uid, platform, ...(binDir ? { binDir } : {}) }, { exec });
    printUninstall(ctx, res, json);
    return res.ok ? EXIT.ok : EXIT.error;
  }
  const res = await runSetup(
    {
      home,
      ccxHome,
      port: parsePort(ctx.env.CCX_PORT),
      uid,
      platform,
      source: currentSource(),
      expect: { version: DAEMON_VERSION, build: DAEMON_BUILD },
      start: !boolFlag(args, "no-start"),
      globalHooks: boolFlag(args, "global-hooks"),
      ...(binDir ? { binDir } : {}),
      ...(ctx.env.PATH ? { path: ctx.env.PATH } : {}),
      ...(appBundleId ? { appBundleId } : {}),
    },
    { exec },
  );
  printSetup(ctx, res, json);
  return res.ok ? EXIT.ok : EXIT.error;
}

function printSetup(ctx: CliContext, r: SetupReport, json: boolean): void {
  if (json) {
    ctx.io.out(JSON.stringify(r));
    return;
  }
  ctx.io.out(`ccx ${r.version} (${r.build})`);
  ctx.io.out(`  binary        ${r.executable.path} [${r.executable.status}]`);
  ctx.io.out(`  hooks         ${r.hooksDir}`);
  ctx.io.out(`  ccx command   ${r.cli.path ?? "-"} [${r.cli.status}]`);
  ctx.io.out(`  LaunchAgent   ${r.launchAgent.path} [${r.launchAgent.status}, ${r.launchAgent.action}]`);
  if (r.globalHooks) ctx.io.out(`  global hooks  [${r.globalHooks.status}]`);
  if (r.daemon) {
    ctx.io.out(
      `  daemon        ${r.daemon.url} ${r.daemon.healthy ? `ok (pid ${r.daemon.pid}, ${r.daemon.version})` : "NOT healthy"}`,
    );
  }
  for (const n of r.notes) ctx.io.out(`  note: ${n}`);
}

function printUninstall(ctx: CliContext, r: UninstallReport, json: boolean): void {
  if (json) {
    ctx.io.out(JSON.stringify(r));
    return;
  }
  ctx.io.out(
    `LaunchAgent ${r.launchAgent}, binary ${r.executable}, ccx command ${r.cli}, hook scripts ${r.hooksDir}, global hooks ${r.globalHooks}`,
  );
  for (const n of r.notes) ctx.io.out(`note: ${n}`);
}

/** `ccx mcp`: the stdio MCP server for claude (`--mcp-config` of the self-contained binary). Never returns. */
export async function mcpCommand(): Promise<number> {
  const { runMcpServer } = await import("@ccx/mcp");
  await runMcpServer();
  // The server exits the process when stdin closes.
  return new Promise<number>(() => {});
}
