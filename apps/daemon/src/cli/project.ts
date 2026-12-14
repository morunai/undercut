/** `ccx project add|list|rename|rm`. */
import { resolve } from "node:path";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { projectHeader } from "./format";
import { requireProject } from "./resolve";

export const PROJECT_USAGE = `usage: ccx project <command>

  add <path> [--name <name>] [--json]   register a git repository as a project
  list [--json]                         list projects
  rename <project> <name> [--json]      change a project's display name (the folder is not touched)
  rm <project> [--force] [--json]       remove a project; --force also deletes its threads (worktrees with
                                        unmerged work are kept on disk; the project folder is never touched)`;

export async function projectCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "add":
      return projectAdd(ctx, rest);
    case "list":
    case "ls":
      return projectList(ctx, rest);
    case "rename":
    case "mv":
      return projectRename(ctx, rest);
    case "rm":
    case "remove":
    case "delete":
      return projectRm(ctx, rest);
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

async function projectRename(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, name] = expectPositionals(args, 2, 2, "ccx project rename <project> <name>") as [string, string];
  const client = ctx.client();
  const target = requireProject(await client.state(), ref, ctx.cwd);
  const { project } = await client.updateProject(target.id, { name });
  ctx.io.out(boolFlag(args, "json") ? JSON.stringify(project) : `renamed ${projectHeader(project, 0)}`);
  return EXIT.ok;
}

async function projectRm(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { force: "boolean", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx project rm <project> [--force]") as [string];
  const client = ctx.client();
  const state = await client.state();
  const target = requireProject(state, ref, ctx.cwd);
  let force = boolFlag(args, "force");
  const count = state.threads.filter((t) => t.projectId === target.id).length;
  if (count > 0 && !force) {
    const ok = ctx.confirm
      ? await ctx.confirm(`Project ${target.name} has ${count} thread(s). Delete them too?`)
      : false;
    if (!ok) throw new CliError(`project ${target.name} still has ${count} thread(s); rerun with --force`, EXIT.error);
    force = true;
  }
  const res = await client.deleteProject(target.id, force);
  if (boolFlag(args, "json")) {
    ctx.io.out(JSON.stringify(res));
    return EXIT.ok;
  }
  ctx.io.out(`removed project ${target.name} (${res.threads.length} thread(s) deleted)`);
  for (const t of res.threads) {
    if (t.keptWorktree) ctx.io.out(`  kept ${t.keptWorktree} (uncommitted or unmerged work)`);
  }
  return EXIT.ok;
}

function help(ctx: CliContext): number {
  ctx.io.out(PROJECT_USAGE);
  return EXIT.ok;
}
