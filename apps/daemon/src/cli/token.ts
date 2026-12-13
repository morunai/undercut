/**
 * `ccx token`: print the token file path; the value only with --show (it grants full daemon access).
 * `ccx token rotate` (ADR 0002 C24, H1 baseline): replace the token, revoking every client. A running daemon is
 * told with SIGHUP; it switches to the new token and closes open event streams and terminals with 4401.
 */
import { statSync } from "node:fs";
import { resolvePaths, rotateToken } from "../config";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import { DaemonClient, daemonUrl, readToken } from "./client";
import type { CliContext } from "./context";
import { EXIT } from "./errors";

export const TOKEN_USAGE = `usage: ccx token [--show]
       ccx token rotate

  Prints the path of the bearer token file ($CCX_HOME/token).
  --show   print the token itself (treat it like a password)
  rotate   replace the token; every client (desktop, iOS, MCP, hooks) must use the new one`;

export async function tokenCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { show: "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(TOKEN_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 1, "ccx token [--show] | ccx token rotate");
  const { tokenPath } = resolvePaths(ctx.env);
  const sub = args.positionals[0];
  if (sub !== undefined) {
    if (sub !== "rotate") {
      ctx.io.err(TOKEN_USAGE);
      return EXIT.usage;
    }
    return rotate(ctx, tokenPath);
  }
  if (boolFlag(args, "show")) {
    ctx.io.out(readToken(tokenPath));
    return EXIT.ok;
  }
  ctx.io.out(tokenPath);
  try {
    const mode = statSync(tokenPath).mode & 0o777;
    if (mode !== 0o600) ctx.io.err(`warning: ${tokenPath} has mode ${mode.toString(8)}; expected 600`);
  } catch {
    ctx.io.err("(not created yet — `ccx daemon` creates it on first start)");
  }
  return EXIT.ok;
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
  ctx.io.out(`new token written to ${tokenPath} (the old one is revoked)`);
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
      ctx.io.out(`daemon (pid ${pid}) now uses the new token; re-pair iOS and restart the desktop app`);
      return EXIT.ok;
    } catch {
      await Bun.sleep(100);
    }
  }
  ctx.io.err(`the daemon (pid ${pid}) did not pick up the new token; restart it`);
  return EXIT.unavailable;
}
