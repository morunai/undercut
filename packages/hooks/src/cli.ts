// ccx-install install|uninstall|status [--settings <path>] [--apply] ...
// Default is a DRY RUN that prints a unified diff of what would change.
import {
  InstallerError,
  applyPlan,
  getStatus,
  planInstall,
  planUninstall,
  renderPlan,
  resolveOptions,
  type Options,
} from "./installer.ts";

const USAGE = `usage: ccx-install <install|uninstall|status> [options]

  --settings <path>    Claude Code settings.json (default: $CLAUDE_CONFIG_DIR/settings.json or ~/.claude/settings.json)
  --ccx-home <path>    ccx home for the statusline stash (default: $CCX_HOME or ~/.ccx)
  --bin-dir <path>     directory containing ccx-hook / ccx-statusline (default: this package's bin/)
  --shell <path|none>  interpreter for hook commands (default: /bin/dash if present, else run scripts directly)
  --claude-md <path>   also add/remove the rename_thread line in this CLAUDE.md
  --no-statusline      leave statusLine alone
  --apply              actually write (default: dry run, prints a unified diff)
  -h, --help
`;

type Write = (s: string) => unknown;

export async function main(argv: string[], out: Write = (s) => process.stdout.write(s), err: Write = (s) => process.stderr.write(s)): Promise<number> {
  try {
    return await run(argv, out, err);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof InstallerError) {
      err(`ccx-install: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

async function run(argv: string[], out: Write, err: Write): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    (cmd ? out : err)(USAGE);
    return cmd ? 0 : 2;
  }
  if (!["install", "uninstall", "status"].includes(cmd)) {
    err(`unknown command: ${cmd}\n${USAGE}`);
    return 2;
  }
  const partial: Partial<Options> = {};
  let apply = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const val = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "--settings": partial.settingsPath = val(); break;
      case "--ccx-home": partial.ccxHome = val(); break;
      case "--bin-dir": partial.binDir = val(); break;
      case "--shell": { const v = val(); partial.shell = v === "none" ? null : v; break; }
      case "--claude-md": partial.claudeMdPath = val(); break;
      case "--no-statusline": partial.statusline = false; break;
      case "--apply": apply = true; break;
      case "-h": case "--help": out(USAGE); return 0;
      default: throw new UsageError(`unknown option: ${a}`);
    }
  }
  const opts = resolveOptions(partial);

  if (cmd === "status") {
    const s = getStatus(opts);
    out(`settings: ${s.settingsPath}${s.settingsExists ? "" : " (missing)"}\n`);
    for (const e of s.events) out(`  ${e.installed ? (e.current ? "ok      " : "outdated") : "missing "} ${e.event}\n`);
    out(`statusline: ${s.statusline}${s.stashFor && s.stashFor !== s.settingsPath ? ` (stash belongs to ${s.stashFor})` : ""}\n`);
    if (s.claudeMd) out(`CLAUDE.md line: ${s.claudeMd}\n`);
    return 0;
  }

  const plan = cmd === "install" ? planInstall(opts) : planUninstall(opts);
  for (const n of plan.notes) err(`note: ${n}\n`);
  if (plan.changes.length === 0) {
    out(cmd === "install" ? "already installed; nothing to do\n" : "nothing to uninstall\n");
    return 0;
  }
  if (!apply) {
    out(renderPlan(plan));
    out(`\n(dry run: nothing written; re-run with --apply)\n`);
    return 0;
  }
  const res = applyPlan(plan);
  for (const b of res.backups) out(`backup:  ${b}\n`);
  for (const w of res.written) out(`wrote:   ${w}\n`);
  for (const r of res.removed) out(`removed: ${r}\n`);
  return 0;
}

class UsageError extends Error {}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
