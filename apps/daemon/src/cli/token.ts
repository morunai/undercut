/**
 * `ccx token`: print the token itself (what the iPhone's Connect screen asks for; treat it like a password);
 * `--path` prints the token file's path instead. Pairing (POST /v1/pairing) is the way that needs no command.
 * `ccx token rotate` (ADR 0002 C24, H1 baseline): replace the Mac's own token. A running daemon is told with SIGHUP;
 * it switches to the new token and closes open event streams and terminals with 4401. Paired devices keep their own
 * keys (ADR 0002 D13): they are revoked one by one in Settings > Devices.
 */
import { statSync } from "node:fs";
import { resolvePaths, rotateToken } from "../config";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import { DaemonClient, daemonUrl, readToken } from "./client";
import type { CliContext } from "./context";
import { EXIT } from "./errors";

export const TOKEN_USAGE = `usage: ccx token [--path]
       ccx token rotate

  Prints the bearer token ($CCX_HOME/token); treat it like a password.
  --path   print the path of the token file instead
  --show   same as no flag (kept for older instructions)
  rotate   replace the token: the Mac app, hooks and MCP pick up the new one; a client given the old one
           needs the new one. Paired devices keep their own keys (revoke them in Settings > Devices)`;

export async function tokenCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { show: "boolean", path: "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(TOKEN_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 1, "ccx token [--path] | ccx token rotate");
  const { tokenPath } = resolvePaths(ctx.env);
  const sub = args.positionals[0];
  if (sub !== undefined) {
    if (sub !== "rotate") {
      ctx.io.err(TOKEN_USAGE);
      return EXIT.usage;
    }
    return rotate(ctx, tokenPath);
  }
  if (boolFlag(args, "path")) {
    ctx.io.out(tokenPath);
    warnMode(ctx, tokenPath);
    return EXIT.ok;
  }
  const token = readToken(tokenPath); // a missing file is a CliError naming what to do
  warnMode(ctx, tokenPath);
  ctx.io.out(token);
  return EXIT.ok;
}

function warnMode(ctx: CliContext, tokenPath: string): void {
  try {
    const mode = statSync(tokenPath).mode & 0o777;
    if (mode !== 0o600) ctx.io.err(`warning: ${tokenPath} has mode ${mode.toString(8)}; expected 600`);
  } catch {
    ctx.io.err("(not created yet — `ccx daemon` creates it on first start)");
  }
}

async function rotate(ctx: CliContext, tokenPath: string): Promise<number> {
  // The running daemon's pid, asked with the old token before it stops working.
  let pid: number | undefined;
  try {
    pid = (await ctx.client().health()).pid;
  } catch {
    pid = undefined;
  }
  const token = rotateToken(tokenPath);
  ctx.io.out(`new token written to ${tokenPath} (the old one no longer works)`);
  if (pid === undefined) {
    ctx.io.out("no running daemon answered; it uses the new token when it starts");
    return EXIT.ok;
  }
  const kill = ctx.kill ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig));
  try {
    kill(pid, "SIGHUP");
  } catch (err) {
    ctx.io.err(`could not signal the daemon (pid ${pid}): ${(err as Error).message}; restart it to apply`);
    return EXIT.unavailable;
  }
  const fresh = new DaemonClient(daemonUrl(ctx.env), token, tokenPath, ctx.fetch);
  for (let i = 0; i < 30; i++) {
    try {
      await fresh.health();
      ctx.io.out(
        `daemon (pid ${pid}) now uses the new token. The Mac app and paired devices carry on; a client given the old token (ccx token) needs the new one`,
      );
      return EXIT.ok;
    } catch {
      await Bun.sleep(100);
    }
  }
  ctx.io.err(`the daemon (pid ${pid}) did not pick up the new token; restart it`);
  return EXIT.unavailable;
}
