/** `ccx group ls|add|rename|color|rm` (thread groups; `ccx thread group` moves a thread). */
import type { ThreadGroup, ThreadGroupColor } from "@ccx/protocol";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { requireGroup, requireProject } from "./resolve";

const COLORS: readonly ThreadGroupColor[] = ["violet", "pink", "teal", "blue", "orange", "green", "yellow", "gray"];

export const GROUP_USAGE = `usage: ccx group <command>

  ls [project] [--json]                       groups per project, in sidebar order, with their thread count
  add <project> <name> [--color <c>] [--json] new group (last); colors: ${COLORS.join(", ")}
  rename <group> <name> [--project <p>]       rename a group
  color <group> <color> [--project <p>]       recolor a group
  rm <group> [--project <p>]                  delete a group; its threads become ungrouped (never deleted)

<group> is a group id, a unique id prefix, or its name (--project when several projects have that name).
Move a thread (with its forks) into a group: ccx thread group <thread> <group> | --none`;

export async function groupCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "ls":
    case "list":
      return groupList(ctx, rest);
    case "add":
    case "new":
      return groupAdd(ctx, rest);
    case "rename":
    case "mv":
      return groupRename(ctx, rest);
    case "color":
      return groupColor(ctx, rest);
    case "rm":
    case "remove":
    case "delete":
      return groupRm(ctx, rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      ctx.io.out(GROUP_USAGE);
      return sub === undefined ? EXIT.usage : EXIT.ok;
    default:
      throw new CliError(`unknown group command "${sub}"\n\n${GROUP_USAGE}`, EXIT.usage);
  }
}

function help(ctx: CliContext): number {
  ctx.io.out(GROUP_USAGE);
  return EXIT.ok;
}

function color(value: string): ThreadGroupColor {
  if (!(COLORS as readonly string[]).includes(value)) {
    throw new CliError(`unknown color "${value}" (one of ${COLORS.join(", ")})`, EXIT.usage);
  }
  return value as ThreadGroupColor;
}

function line(g: ThreadGroup, threads: number): string {
  return `  ${g.id}  ${g.name}  [${g.color}]  ${threads} thread(s)${g.collapsed ? "  (collapsed)" : ""}`;
}

async function groupList(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [projectRef] = expectPositionals(args, 0, 1, "ccx group ls [project] [--json]");
  const state = await ctx.client().state();
  const projects = projectRef === undefined ? state.projects : [requireProject(state, projectRef, ctx.cwd)];
  const ids = new Set(projects.map((p) => p.id));
  const groups = (state.groups ?? []).filter((g) => ids.has(g.projectId));
  if (boolFlag(args, "json")) {
    ctx.io.out(JSON.stringify(groups));
    return EXIT.ok;
  }
  for (const p of projects) {
    const mine = groups.filter((g) => g.projectId === p.id).sort((a, b) => a.order - b.order);
    if (projectRef === undefined && mine.length === 0) continue;
    ctx.io.out(`${p.name} (${p.id})`);
    if (mine.length === 0) ctx.io.out("  no groups — add one with `ccx group add <project> <name>`");
    for (const g of mine) ctx.io.out(line(g, state.threads.filter((t) => t.groupId === g.id).length));
  }
  if (projectRef === undefined && groups.length === 0)
    ctx.io.out("no groups — add one with `ccx group add <project> <name>`");
  return EXIT.ok;
}

async function groupAdd(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { color: "string", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [projectRef, name] = expectPositionals(args, 2, 2, "ccx group add <project> <name> [--color <c>]") as [
    string,
    string,
  ];
  const client = ctx.client();
  const project = requireProject(await client.state(), projectRef, ctx.cwd);
  const c = stringFlag(args, "color");
  const { group } = await client.createGroup(project.id, { name, ...(c !== undefined ? { color: color(c) } : {}) });
  ctx.io.out(
    boolFlag(args, "json") ? JSON.stringify(group) : `added group ${group.name} (${group.id}) to ${project.name}`,
  );
  return EXIT.ok;
}

/** The group named by `ref`, within `--project` when given. */
async function target(ctx: CliContext, ref: string, projectRef: string | undefined): Promise<ThreadGroup> {
  const state = await ctx.client().state();
  const project = projectRef === undefined ? undefined : requireProject(state, projectRef, ctx.cwd);
  return requireGroup(state, ref, project?.id);
}

async function groupRename(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { project: "string", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, name] = expectPositionals(args, 2, 2, "ccx group rename <group> <name>") as [string, string];
  const g = await target(ctx, ref, stringFlag(args, "project"));
  const { group } = await ctx.client().updateGroup(g.id, { name });
  ctx.io.out(boolFlag(args, "json") ? JSON.stringify(group) : `renamed group ${g.name} to ${group.name}`);
  return EXIT.ok;
}

async function groupColor(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { project: "string", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, value] = expectPositionals(args, 2, 2, "ccx group color <group> <color>") as [string, string];
  const c = color(value);
  const g = await target(ctx, ref, stringFlag(args, "project"));
  const { group } = await ctx.client().updateGroup(g.id, { color: c });
  ctx.io.out(boolFlag(args, "json") ? JSON.stringify(group) : `group ${group.name} is ${group.color}`);
  return EXIT.ok;
}

async function groupRm(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { project: "string", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx group rm <group> [--project <p>]") as [string];
  const g = await target(ctx, ref, stringFlag(args, "project"));
  const res = await ctx.client().deleteGroup(g.id);
  ctx.io.out(
    boolFlag(args, "json")
      ? JSON.stringify(res)
      : `removed group ${g.name} (${res.threadIds.length} thread(s) are ungrouped now)`,
  );
  return EXIT.ok;
}
