/** `ccx token`: print the token file path; the value only with --show (it grants full daemon access). */
import { statSync } from "node:fs";
import { resolvePaths } from "../config";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import { readToken } from "./client";
import type { CliContext } from "./context";
import { EXIT } from "./errors";

export const TOKEN_USAGE = `usage: ccx token [--show]

  Prints the path of the bearer token file ($CCX_HOME/token).
  --show   print the token itself (treat it like a password)`;

export function tokenCommand(ctx: CliContext, argv: readonly string[]): number {
  const args = parseArgs(argv, { show: "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(TOKEN_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 0, "ccx token [--show]");
  const { tokenPath } = resolvePaths(ctx.env);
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
