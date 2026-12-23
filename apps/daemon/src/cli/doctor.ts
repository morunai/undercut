/** `ccx doctor`: read-only health checks (versions, install state, daemon, token, Tailscale, launchd). */
import { type DoctorCheck, defaultExec, runDoctor } from "../install";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import type { CliContext } from "./context";
import { EXIT } from "./errors";
import { installOptionsFromArgs } from "./install";

export const DOCTOR_USAGE = `usage: ccx doctor [--settings <path>] [--claude-md <path>] [--json]

  Checks claude and tmux versions (against the versions ccx was verified with), the hooks of the claude
  sessions Undercut starts, the optional global hooks and statusline, the MCP config, that the daemon
  answers, token file permissions, the Tailscale address and the launchd agent. Changes nothing. Exits 1
  if any check fails.`;

const LABEL: Record<DoctorCheck["level"], string> = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "info" };

export async function doctorCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { settings: "string", "claude-md": "string", json: "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(DOCTOR_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 0, "ccx doctor [--settings <path>] [--claude-md <path>] [--json]");
  const checks = await runDoctor({
    env: ctx.env,
    exec: ctx.exec ?? defaultExec,
    fetch: ctx.fetch,
    uid: ctx.uid ?? process.getuid?.() ?? -1,
    platform: ctx.platform ?? process.platform,
    ...(ctx.tailscale ? { tailscale: ctx.tailscale } : {}),
    install: installOptionsFromArgs(ctx, args.flags),
  });
  if (boolFlag(args, "json")) ctx.io.out(JSON.stringify(checks));
  else {
    const width = Math.max(...checks.map((c) => c.name.length));
    for (const c of checks) {
      ctx.io.out(`${LABEL[c.level]}  ${c.name.padEnd(width)}  ${c.detail}`);
      if (c.fix && c.level !== "ok") ctx.io.out(`${" ".repeat(width + 8)}→ ${c.fix}`);
    }
  }
  return checks.some((c) => c.level === "fail") ? EXIT.error : EXIT.ok;
}
