/** `ccx thread new|list|fork|handoff|rm|prompt|open|rename|move|group|trust|pin|done|note`. */
import type {
  CreateThreadRequest,
  ForkThreadRequest,
  NewThreadKind,
  ProcessIdentity,
  PromptRequest,
  Thread,
} from "@ccx/protocol";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { renderState, STATUS_GLYPH } from "./format";
import { existingDir, FULL_THREAD_ID, findProject, requireGroup, requireProject, requireThread } from "./resolve";

export const THREAD_USAGE = `usage: ccx thread <command>

  new <project> <title> [--prompt <text>] [--kind issue|task|terminal] [--terminal] [--worktree] [--branch <b>]
      [--base <ref>] [--group <group>] [--agent claude|codex] [--json]
                                    --terminal: a normal terminal tab (login shell); \`claude\` typed there is tracked
      <project> is a project id, name or repo path (an unknown repo path registers the project)
  list [project] [--json]           fork tree per project (↳ = fork; ◆ needs input, ● working, ○ idle, ✓ done, ✗ failed)
  fork <thread> [--name <title>] [--prompt <text>] [--worktree] [--branch <b>] [--json]
  handoff <thread> --to claude|codex [--note <text>] [--yes]
                                    the other agent continues in the same tab and folder: shows the text it is sent
                                    and asks first (--yes: does not ask)
  handoff <thread> --undo           back to the agent and conversation before the handoff
  rm <thread> [--force]             kill window, remove worktree, delete branch if merged (--force: even if not)
  prompt <thread> <text> [--no-submit] [--command]
                                    send a prompt (gated: only while claude is idle at an empty prompt;
                                    a dormant/exited thread starts with it). --command: a leading / or !
                                    runs a slash command / bash line (Q10)
  open <thread>                     start claude in the thread's window (resumes its latest session)
  adopt <thread> [--force]          move a session started outside ccx into a ccx window (quit it there first;
                                    --force: ignore other claude processes in the same folder)
  rename <thread> <title>           change the thread title
  move <thread> --top-level | --under <parent>
                                    un-nest a fork (it stays top level: auto-detection never re-nests it), or
                                    nest a thread under another thread of the same project
  group <thread> <group> | --none   move the thread's tree (its root and every fork) into a group of its project,
                                    or out of any group
  trust <thread>                    answer "Yes, I trust this folder" on the dialog shown (Q12, never automatic)
  takeover <thread> [--yes] [--json]
                                    the session is open in another terminal: end that claude, resume it in ccx
                                    (asks first; --yes when not at a terminal)
  pin <thread> [--off]              pinned threads start right after a daemon restart
  done <thread> [--off]             mark the thread done (user-set status)
  note <thread> <text> | --clear    set or clear the status note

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
    case "handoff":
      return threadHandoff(ctx, rest);
    case "rm":
    case "delete":
      return threadRm(ctx, rest);
    case "prompt":
      return threadPrompt(ctx, rest);
    case "open":
      return threadOpen(ctx, rest);
    case "adopt":
      return threadAdopt(ctx, rest);
    case "rename":
      return threadRename(ctx, rest);
    case "move":
      return threadMove(ctx, rest);
    case "group":
      return threadGroup(ctx, rest);
    case "trust":
      return threadTrust(ctx, rest);
    case "takeover":
    case "take-over":
      return threadTakeover(ctx, rest);
    case "pin":
      return threadFlag(ctx, rest, "pin");
    case "done":
      return threadFlag(ctx, rest, "done");
    case "note":
      return threadNote(ctx, rest);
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
  const where = t.branch ? `branch ${t.branch}  ${t.worktreePath ?? t.cwd}` : `cwd ${t.cwd ?? t.worktreePath}`;
  return `${STATUS_GLYPH[t.status]} ${t.id}  ${t.title}${parent}\n  window ${t.tmuxWindow}  ${where}`;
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
    worktree: "boolean",
    terminal: "boolean",
    group: "string",
    agent: "string",
    json: "boolean",
  });
  if (boolFlag(args, "help")) return help(ctx);
  const [projectRef, title] = expectPositionals(args, 2, 2, "ccx thread new <project> <title> [--prompt <text>]") as [
    string,
    string,
  ];
  const kind = boolFlag(args, "terminal") ? "terminal" : stringFlag(args, "kind");
  if (kind !== undefined && kind !== "issue" && kind !== "task" && kind !== "terminal") {
    throw new CliError(`--kind must be "issue", "task" or "terminal" (forks use \`ccx thread fork\`)`, EXIT.usage);
  }
  const client = ctx.client();
  const req: CreateThreadRequest = { title };
  const state = await client.state();
  const project = findProject(state, projectRef, ctx.cwd);
  if (project) req.projectId = project.id;
  else {
    const repoPath = existingDir(projectRef, ctx.cwd);
    if (!repoPath) throw new CliError(`unknown project "${projectRef}" (not a project id/name or a directory)`);
    req.repoPath = repoPath;
  }
  const groupRef = stringFlag(args, "group");
  if (groupRef !== undefined) {
    if (!project) throw new CliError("--group needs a registered project (add it first: ccx project add)", EXIT.usage);
    req.groupId = requireGroup(state, groupRef, project.id).id;
  }
  if (kind) req.kind = kind as NewThreadKind;
  const prompt = stringFlag(args, "prompt");
  if (prompt !== undefined) req.prompt = prompt;
  const branch = stringFlag(args, "branch");
  if (branch !== undefined) req.branch = branch;
  const base = stringFlag(args, "base");
  if (base !== undefined) req.baseRef = base;
  const agent = stringFlag(args, "agent");
  if (agent !== undefined) req.agent = agent;
  if (boolFlag(args, "worktree")) req.worktree = true;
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

async function threadHandoff(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { to: "string", note: "string", yes: "boolean", undo: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const usage = "ccx thread handoff <thread> --to <agent> [--note <text>] [--yes] | --undo";
  const [ref] = expectPositionals(args, 1, 1, usage) as [string];
  const to = stringFlag(args, "to");
  if (boolFlag(args, "undo") === (to !== undefined)) throw new CliError(`usage: ${usage}`, EXIT.usage);
  const id = await threadId(ctx, ref);
  const client = ctx.client();
  if (to === undefined) {
    const { thread } = await client.undoHandoff(id);
    ctx.io.out(`${id} is with ${thread.agent ?? "claude"} again`);
    return EXIT.ok;
  }
  const preview = await client.handoffPreview(id, to);
  if (!boolFlag(args, "yes")) ctx.io.out(`${preview.text}\n`);
  for (const w of preview.warnings) ctx.io.err(`! ${w.text}`);
  if (!boolFlag(args, "yes")) {
    const question = `Send this text to ${preview.recipient}? ${preview.from} stops, ${to} continues in the same folder.`;
    if (!ctx.confirm) throw new CliError(`${question} Run again with --yes to confirm.`, EXIT.usage);
    if (!(await ctx.confirm(question))) return EXIT.error;
  }
  const note = stringFlag(args, "note");
  const { thread } = await client.handOver(id, {
    to,
    digest: preview.digest,
    ...(note !== undefined ? { note } : {}),
    ...(preview.warnings.some((w) => w.kind === "working") ? { stopWork: true } : {}),
  });
  ctx.io.out(`${id} continues with ${thread.agent ?? "claude"}`);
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
  const args = parseArgs(argv, { "no-submit": "boolean", command: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref, text] = expectPositionals(args, 2, 2, "ccx thread prompt <thread> <text> [--no-submit] [--command]") as [
    string,
    string,
  ];
  const id = await threadId(ctx, ref);
  const req: PromptRequest = { text };
  if (boolFlag(args, "no-submit")) req.submit = false;
  if (boolFlag(args, "command")) req.asCommand = true;
  const res = await ctx.client().prompt(id, req);
  const how: Record<string, string> = {
    submitted: "sent to",
    pending: "pasted (not submitted) into",
    launched: "started claude with the prompt in",
  };
  ctx.io.out(`${how[res.delivery ?? "submitted"] ?? "sent to"} ${id}`);
  return EXIT.ok;
}

async function threadTrust(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, {});
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread trust <thread>") as [string];
  const id = await threadId(ctx, ref);
  await ctx.client().trust(id);
  ctx.io.out(`trusted the folder of ${id}`);
  return EXIT.ok;
}

async function threadTakeover(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean", yes: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread takeover <thread> [--yes]") as [string];
  const id = await threadId(ctx, ref);
  // Fresh state: the daemon ends exactly the processes confirmed here (pid, start time and session), nothing else.
  const state = await ctx.client().state();
  const away = state.threads.find((t) => t.id === id)?.openElsewhere;
  if (!away?.processes?.length) throw new CliError(`the session of ${id} is not open in another terminal`, EXIT.error);
  const where = [away.app, away.tty].filter(Boolean).join(" ") || "another terminal";
  const question = `End claude (pid ${away.pids.join(", ")}) in ${where} and resume it in ccx?`;
  if (!boolFlag(args, "yes")) {
    if (!ctx.confirm) throw new CliError(`${question} Run again with --yes to confirm.`, EXIT.usage);
    if (!(await ctx.confirm(question))) return EXIT.error;
  }
  const [first, ...more] = away.processes;
  const res = await ctx.client().takeover(id, { processes: [first as ProcessIdentity, ...more] });
  ctx.io.out(
    boolFlag(args, "json") ? JSON.stringify(res) : `took over ${id} (ended pid ${res.killedPids.join(", ") || "-"})`,
  );
  return EXIT.ok;
}

async function threadFlag(ctx: CliContext, argv: readonly string[], what: "pin" | "done"): Promise<number> {
  const args = parseArgs(argv, { off: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, `ccx thread ${what} <thread> [--off]`) as [string];
  const id = await threadId(ctx, ref);
  const on = !boolFlag(args, "off");
  const { thread } = await ctx.client().updateThread(id, what === "pin" ? { pinned: on } : { done: on });
  ctx.io.out(
    what === "pin" ? `${thread.id} ${thread.pinned ? "pinned" : "unpinned"}` : `${thread.id} is ${thread.status}`,
  );
  return EXIT.ok;
}

async function threadNote(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { clear: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const clear = boolFlag(args, "clear");
  const [ref, text] = expectPositionals(
    args,
    clear ? 1 : 2,
    clear ? 1 : 2,
    "ccx thread note <thread> <text> | ccx thread note <thread> --clear",
  ) as [string, string | undefined];
  const id = await threadId(ctx, ref);
  const { thread } = await ctx.client().updateThread(id, { statusNote: clear ? null : (text as string) });
  ctx.io.out(thread.statusNote ? `${thread.id}: ${thread.statusNote}` : `${thread.id}: note cleared`);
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

async function threadAdopt(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { force: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const [ref] = expectPositionals(args, 1, 1, "ccx thread adopt <thread> [--force]") as [string];
  const id = await threadId(ctx, ref);
  await ctx.client().adopt(id, boolFlag(args, "force"));
  ctx.io.out(`moved ${id} into ccx (tmux window ${id}); attach with: ccx attach ${id}`);
  return EXIT.ok;
}

async function threadMove(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { "top-level": "boolean", under: "string" });
  if (boolFlag(args, "help")) return help(ctx);
  const usage = "ccx thread move <thread> --top-level | --under <parent>";
  const [ref] = expectPositionals(args, 1, 1, usage) as [string];
  const top = boolFlag(args, "top-level");
  const under = stringFlag(args, "under");
  if (top === (under !== undefined)) throw new CliError(`usage: ${usage}`, EXIT.usage);
  const id = await threadId(ctx, ref);
  const parentThreadId = under === undefined ? null : await threadId(ctx, under);
  const { thread } = await ctx.client().updateThread(id, { parentThreadId });
  ctx.io.out(
    thread.parentThreadId ? `${thread.id} is now under ${thread.parentThreadId}` : `${thread.id} is now top level`,
  );
  return EXIT.ok;
}

async function threadGroup(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { none: "boolean", json: "boolean" });
  if (boolFlag(args, "help")) return help(ctx);
  const usage = "ccx thread group <thread> <group> | ccx thread group <thread> --none";
  const none = boolFlag(args, "none");
  const [ref, groupRef] = expectPositionals(args, none ? 1 : 2, none ? 1 : 2, usage) as [string, string | undefined];
  const state = await ctx.client().state();
  const target = requireThread(state, ref);
  const group = groupRef === undefined ? undefined : requireGroup(state, groupRef, target.projectId);
  const { thread } = await ctx.client().updateThread(target.id, { groupId: group?.id ?? null });
  if (boolFlag(args, "json")) ctx.io.out(JSON.stringify(thread));
  else ctx.io.out(group ? `${thread.id} is now in group ${group.name}` : `${thread.id} is not in a group now`);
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
