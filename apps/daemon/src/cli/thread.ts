/** `ccx thread new|list|fork|rm|prompt`. */
import type { CreateThreadRequest, ForkThreadRequest, NewThreadKind, Thread } from "@ccx/protocol";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { renderState, STATUS_GLYPH } from "./format";
import { existingDir, FULL_THREAD_ID, findProject, requireProject, requireThread } from "./resolve";

export const THREAD_USAGE = `usage: ccx thread <command>

  new <project> <title> [--prompt <text>] [--kind issue|task] [--branch <b>] [--base <ref>] [--no-worktree] [--json]
      <project> is a project id, name or repo path (an unknown repo path registers the project)
  list [project] [--json]           fork tree per project (↳ = fork; ◆ needs input, ● working, ○ idle, ✓ done, ✗ failed)
  fork <thread> [--name <title>] [--prompt <text>] [--worktree] [--branch <b>] [--json]
  rm <thread> [--force]             kill window, remove worktree, delete branch if merged (--force: even if not)
  prompt <thread> <text> [--no-submit]   paste a prompt into the thread's claude
  open <thread>                     start claude in the thread's window (resumes its latest session)
  rename <thread> <title>           change the thread title

<thread> is a thread id, a unique id prefix, or an exact title.`;

export async function threadCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "new":
      return threadNew(ctx, rest);
    case "list":
    case "ls":
      return threadList(ctx, rest);
    case "fork":
      return threadFork(ctx, rest);
    case "rm":
    case "delete":
      return threadRm(ctx, rest);
    case "prompt":
      return threadPrompt(ctx, rest);
    case "open":
      return threadOpen(ctx, rest);
    case "rename":
      return threadRename(ctx, rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      ctx.io.out(THREAD_USAGE);
      return sub === undefined ? EXIT.usage : EXIT.ok;
    default:
      throw new CliError(`unknown thread command "${sub}"\n\n${THREAD_USAGE}`, EXIT.usage);
  }
}

function help(ctx: CliContext): number {
  ctx.io.out(THREAD_USAGE);
  return EXIT.ok;
}

function summary(t: Thread): string {
  const parent = t.parentThreadId ? ` (fork of ${t.parentThreadId})` : "";
  return `${STATUS_GLYPH[t.status]} ${t.id}  ${t.title}${parent}\n  window ${t.tmuxWindow}  branch ${t.branch}  ${t.worktreePath}`;
}

/** Full ids go straight to the daemon; anything else is resolved against GET /v1/state. */
async function threadId(ctx: CliContext, ref: string): Promise<string> {
  if (FULL_THREAD_ID.test(ref)) return ref;
  return requireThread(await ctx.client().state(), ref).id;
}

async function threadNew(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {
    prompt: "string",
    kind: "string",
    branch: "string",
    base: "string",
    "no-worktree": "boolean",
    json: "boolean",
  });
  if (boolFlag(args, "help")) return help(ctx);
  const [projectRef, title] = expectPositionals(args, 2, 2, "ccx thread new <project> <title> [--prompt <text>]") as [
    string,
    string,
  ];
  const kind = stringFlag(args, "kind");
  if (kind !== undefined && kind !== "issue" && kind !== "task") {
    throw new CliError(`--kind must be "issue" or "task" (forks use \`ccx thread fork\`)`, EXIT.usage);
  }
  const client = ctx.client();
  const req: CreateThreadRequest = { title };
  const project = findProject(await client.state(), projectRef, ctx.cwd);
  if (project) req.projectId = project.id;
  else {
    const repoPath = existingDir(projectRef, ctx.cwd);
    if (!repoPath) throw new CliError(`unknown project "${projectRef}" (not a project id/name or a directory)`);
    req.repoPath = repoPath;
  }
  if (kind) req.kind = kind as NewThreadKind;
  const prompt = stringFlag(args, "prompt");
  if (prompt !== undefined) req.prompt = prompt;
  const branch = stringFlag(args, "branch");
  if (branch !== undefined) req.branch = branch;
  const base = stringFlag(args, "base");
  if (base !== undefined) req.baseRef = base;
  if (boolFlag(args, "no-worktree")) req.worktree = false;

  const res = await client.createThread(req);
  if (boolFlag(args, "json")) ctx.io.out(JSON.stringify(res));
  else ctx.io.out(`created in ${res.project.name}: ${summary(res.thread)}`);
  return EXIT.ok;
}

async function threadList(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [projectRef] = expectPositionals(args, 0, 1, "ccx thread list [project] [--json]");
  const state = await ctx.client().state();
  const projects = projectRef === undefined ? state.projects : [requireProject(state, projectRef, ctx.cwd)];
  if (boolFlag(args, "json")) {
    const ids = new Set(projects.map((p) => p.id));
    ctx.io.out(JSON.stringify(state.threads.filter((t) => ids.has(t.projectId))));
    return EXIT.ok;
  }
  for (const line of renderState(state, projects)) ctx.io.out(line);
  return EXIT.ok;
}

async function threadFork(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {
    name: "string",
    prompt: "string",
    worktree: "boolean",
    branch: "string",
    json: "boolean",
  });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread fork <thread> [--name <title>]") as [string];
  const req: ForkThreadRequest = {};
  const name = stringFlag(args, "name");
  if (name !== undefined) req.title = name;
  const prompt = stringFlag(args, "prompt");
  if (prompt !== undefined) req.prompt = prompt;
  const branch = stringFlag(args, "branch");
  if (branch !== undefined && !boolFlag(args, "worktree")) {
    throw new CliError("--branch only applies with --worktree", EXIT.usage);
  }
  if (boolFlag(args, "worktree")) req.worktree = true;
  if (branch !== undefined) req.branch = branch;

  const res = await ctx.client().fork(await threadId(ctx, ref), req);
  ctx.io.out(boolFlag(args, "json") ? JSON.stringify(res) : `forked: ${summary(res.thread)}`);
  return EXIT.ok;
}

async function threadRm(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { force: "boolean", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread rm <thread> [--force]") as [string];
  const id = await threadId(ctx, ref);
  const client = ctx.client();
  let res: Awaited<ReturnType<typeof client.deleteThread>>;
  try {
    res = await client.deleteThread(id, boolFlag(args, "force"));
  } catch (err) {
    if (!(err instanceof CliError) || err.apiCode !== "branch_unmerged" || boolFlag(args, "force")) throw err;
    const ok = ctx.confirm
      ? await ctx.confirm(`${err.message}. Delete ${id} anyway (unmerged/uncommitted work is lost)?`)
      : false;
    if (!ok) {
      throw new CliError(`${err.message}; nothing was deleted (rerun with --force to delete anyway)`, EXIT.error);
    }
    res = await client.deleteThread(id, true);
  }
  if (boolFlag(args, "json")) {
    ctx.io.out(JSON.stringify(res));
    return EXIT.ok;
  }
  const yesNo = (b: boolean) => (b ? "yes" : "no");
  ctx.io.out(
    `deleted ${res.threadId}  window killed: ${yesNo(res.windowKilled)}, worktree removed: ${yesNo(res.worktreeRemoved)}, branch deleted: ${yesNo(res.branchDeleted)}`,
  );
  return EXIT.ok;
}

async function threadPrompt(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { "no-submit": "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, text] = expectPositionals(args, 2, 2, "ccx thread prompt <thread> <text> [--no-submit]") as [
    string,
    string,
  ];
  const id = await threadId(ctx, ref);
  await ctx.client().prompt(id, boolFlag(args, "no-submit") ? { text, submit: false } : { text });
  ctx.io.out(`sent to ${id}`);
  return EXIT.ok;
}

async function threadOpen(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {});
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread open <thread>") as [string];
  const id = await threadId(ctx, ref);
  await ctx.client().open(id);
  ctx.io.out(`opened ${id} (tmux window ${id})`);
  return EXIT.ok;
}

async function threadRename(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {});
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, title] = expectPositionals(args, 2, 2, "ccx thread rename <thread> <title>") as [string, string];
  const id = await threadId(ctx, ref);
  const { thread } = await ctx.client().updateThread(id, { title });
  ctx.io.out(`renamed ${thread.id} to "${thread.title}"`);
  return EXIT.ok;
}
