/** `ccx project add|list`. */
import { resolve } from "node:path";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { projectHeader } from "./format";

export const PROJECT_USAGE = `usage: ccx project <command>

  add <path> [--name <name>] [--json]   register a git repository as a project
  list [--json]                         list projects`;

export async function projectCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "add":
      return projectAdd(ctx, rest);
    case "list":
    case "ls":
      return projectList(ctx, rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      ctx.io.out(PROJECT_USAGE);
      return sub === undefined ? EXIT.usage : EXIT.ok;
    default:
      throw new CliError(`unknown project command "${sub}"\n\n${PROJECT_USAGE}`, EXIT.usage);
  }
}

async function projectAdd(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { name: "string", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [path] = expectPositionals(args, 1, 1, "ccx project add <path> [--name <name>]");
  // Resolved here, validated by the daemon (it may run on another host via CCX_DAEMON_URL).
  const repoPath = resolve(ctx.cwd, path as string);
  const name = stringFlag(args, "name");
  const { project } = await ctx.client().createProject(name === undefined ? { repoPath } : { repoPath, name });
  ctx.io.out(boolFlag(args, "json") ? JSON.stringify(project) : `added ${projectHeader(project, 0)}`);
  return EXIT.ok;
}

async function projectList(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  expectPositionals(args, 0, 0, "ccx project list [--json]");
  const state = await ctx.client().state();
  if (boolFlag(args, "json")) {
    ctx.io.out(JSON.stringify(state.projects));
    return EXIT.ok;
  }
  if (!state.projects.length) ctx.io.out("no projects — add one with `ccx project add <path>`");
  for (const p of state.projects) {
    ctx.io.out(projectHeader(p, state.threads.filter((t) => t.projectId === p.id).length));
  }
  return EXIT.ok;
}

function help(ctx: CliContext): number {
  ctx.io.out(PROJECT_USAGE);
  return EXIT.ok;
}
