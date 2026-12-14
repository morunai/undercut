/**
 * `ccx install` / `ccx uninstall`: hooks, statusline wrapper, CLAUDE.md line and the MCP config
 * (SPEC §4.2, §4.4, §4.5 as amended). Dry run by default; `--apply` writes (with a backup).
 */
import { resolve } from "node:path";
import { resolvePaths } from "../config";
import { CcxError } from "../errors";
import {
  type CcxInstallOptions,
  claudeConfigDir,
  defaultHookBins,
  extractHookBins,
  type InstallResult,
  SettingsInstaller,
} from "../install";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";

export const INSTALL_USAGE = `usage: ccx install [--apply] [--settings <path>] [--claude-md <path>] [options]
       ccx uninstall [--apply] [--settings <path>] [--claude-md <path>] [options]

  Adds (or removes) the ccx hooks and statusline wrapper in Claude Code's user settings, the
  rename_thread line in the global CLAUDE.md, and $CCX_HOME/mcp.json (the --mcp-config file ccx
  passes to the claude it launches). Without --apply it only prints the diff.

  --apply              write the changes (a backup of each edited file is kept next to it)
  --settings <path>    settings file (default: $CLAUDE_CONFIG_DIR/settings.json or ~/.claude/settings.json)
  --claude-md <path>   CLAUDE.md for the rename_thread line (default: next to the settings file)
  --no-claude-md       leave CLAUDE.md alone
  --no-statusline      leave statusLine alone
  --no-mcp             leave $CCX_HOME/mcp.json alone
  --harden             also deny claude Read/Edit of $CCX_HOME (opt-in, ADR 0002 H6)
  --json               print the report as JSON`;

const FLAGS = {
  apply: "boolean",
  settings: "string",
  "claude-md": "string",
  "no-claude-md": "boolean",
  "no-statusline": "boolean",
  "no-mcp": "boolean",
  harden: "boolean",
  json: "boolean",
} as const;

const MARK = { add: "+", update: "~", remove: "-", unchanged: "=" } as const;

/** Install options for this environment and these flags (exported for tests and `ccx doctor`). */
export function installOptionsFromArgs(ctx: CliContext, flags: Record<string, string | true>): CcxInstallOptions {
  const home = ctx.env.HOME;
  if (!home) throw new CliError("HOME is not set", EXIT.usage);
  const dir = claudeConfigDir(home, ctx.env);
  const settings =
    typeof flags.settings === "string" ? resolve(ctx.cwd, flags.settings) : resolve(dir, "settings.json");
  const claudeMd =
    typeof flags["claude-md"] === "string" ? resolve(ctx.cwd, flags["claude-md"]) : resolve(dir, "CLAUDE.md");
  if (flags["no-claude-md"] === true && typeof flags["claude-md"] === "string") {
    throw new CliError("--claude-md and --no-claude-md exclude each other", EXIT.usage);
  }
  return {
    home,
    ccxHome: resolvePaths(ctx.env).home,
    settingsPath: settings,
    ...defaultHookBins(resolvePaths(ctx.env).home),
    ...(flags["no-claude-md"] === true ? {} : { claudeMdPath: claudeMd }),
    ...(flags["no-statusline"] === true ? { statusline: false } : {}),
    ...(flags["no-mcp"] === true ? { mcp: false as const } : {}),
    ...(flags.harden === true ? { harden: true } : {}),
    dryRun: flags.apply !== true,
  };
}

export async function installCommand(
  ctx: CliContext,
  kind: "install" | "uninstall",
  argv: readonly string[],
): Promise<number> {
  const args = parseArgs(argv, FLAGS);
  if (boolFlag(args, "help")) {
    ctx.io.out(INSTALL_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 0, `ccx ${kind} [--apply] [--settings <path>] [--claude-md <path>]`);
  const opts = installOptionsFromArgs(ctx, args.flags);
  // The compiled binary's hook scripts are written out only when the change is applied (never on a dry run).
  if (kind === "install" && !opts.dryRun) extractHookBins(opts.ccxHome);
  const installer = new SettingsInstaller();
  let report: InstallResult;
  try {
    report = kind === "install" ? await installer.install(opts) : await installer.uninstall(opts);
  } catch (err) {
    if (err instanceof CcxError) throw new CliError(err.message, EXIT.error, err.code);
    throw err;
  }
  if (boolFlag(args, "json")) {
    const { applied: _applied, ...rest } = report;
    ctx.io.out(JSON.stringify({ ...rest, dryRun: opts.dryRun === true }));
    return EXIT.ok;
  }
  for (const note of report.notes) ctx.io.err(`note: ${note}`);
  const changed = report.diff !== "";
  if (!changed) {
    ctx.io.out(kind === "install" ? "already installed; nothing to do" : "nothing to uninstall");
    return EXIT.ok;
  }
  if (opts.dryRun) for (const line of report.diff.replace(/\n$/, "").split("\n")) ctx.io.out(line);
  for (const c of report.changes) {
    if (c.action !== "unchanged") ctx.io.out(`${MARK[c.action]} ${c.description}  (${c.path})`);
  }
  if (opts.dryRun) {
    ctx.io.out(`(dry run: nothing written; re-run with \`ccx ${kind} --apply\`)`);
    return EXIT.ok;
  }
  if (report.backupPath) ctx.io.out(`backup: ${report.backupPath}`);
  for (const w of report.applied?.written ?? []) ctx.io.out(`wrote: ${w}`);
  for (const r of report.applied?.removed ?? []) ctx.io.out(`removed: ${r}`);
  if (kind === "install") ctx.io.out("restart running claude sessions to pick up the hooks");
  return EXIT.ok;
}
