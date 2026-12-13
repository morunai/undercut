/**
 * `ccx attach <thread>` and `ccx ssh-attach` (DECISIONS-2026-12-13 / Q11, ADR 0001 D32, S11; ADR 0002 D19).
 *
 * Attaches the terminal to the thread's window on the dedicated server (`tmux -L ccx`, CCX_TMUX_SOCKET
 * overrides) through its own grouped view session `ccx-view-cli-…`, so this client never moves another
 * client's current window. Selecting the window (and the attach itself) releases a lazy placeholder exactly
 * once (D29.5). `destroy-unattached` is set only after tmux lists the client; the view is killed on exit.
 * The user's default tmux server is never touched.
 *
 * `ssh-attach` is the forced command of the iPhone's SSH key: it reads `SSH_ORIGINAL_COMMAND`, which must be
 * exactly `attach <thread id>`, and does the same attach. Nothing else is ever run.
 */
import { randomBytes } from "node:crypto";
import { TMUX_SESSION } from "../config";
import { CcxError } from "../errors";
import { LANE_ID_RE } from "../lanes/scan";
import { type CliTmuxServer, createTmuxServer } from "../tmux/server";
import { boolFlag, expectPositionals, parseArgs } from "./args";
import type { CliContext } from "./context";
import { CliError, EXIT } from "./errors";
import { FULL_THREAD_ID, requireThread } from "./resolve";

export const ATTACH_USAGE = `usage: ccx attach <thread|lane> [--no-open]

  Attach this terminal to the thread's claude window (tmux -L ccx) through a private grouped view session.
  Detach with the tmux prefix + d; claude keeps running. A dormant thread starts when attached.
  A lane id (\`ccx lanes\`) attaches to a shell in that lane's worktree (made on demand; ADR 0003).
  --no-open   do not ask the daemon to (re)start claude / make the lane shell first

<thread> is a thread id, a unique id prefix, or an exact title.`;

export const SSH_ATTACH_USAGE = `usage: ccx ssh-attach

  SSH forced command (authorized_keys command="ccx ssh-attach"): runs \`ccx attach <id>\` for
  SSH_ORIGINAL_COMMAND="attach <thread id>" and refuses anything else.`;

/** S11 / 0002 D19: the only command an SSH key may run. */
export const SSH_ORIGINAL_COMMAND = /^attach ([A-Za-z0-9_-]{1,64})$/;

/** The attach client (stdio inherited). */
export interface AttachProcess {
  readonly exited: Promise<number>;
}

export type ViewTmux = Pick<
  CliTmuxServer,
  "createView" | "markAttached" | "killView" | "attachArgv" | "attachEnv" | "viewClients"
>;

export interface AttachDeps {
  /** Default: createTmuxServer on CCX_TMUX_SOCKET ?? "ccx", session "ccx". */
  tmux?: ViewTmux;
  /** Default: Bun.spawn with inherited stdio (the user's terminal becomes the tmux client). */
  spawn?: (argv: readonly string[], env: Record<string, string>) => AttachProcess;
  /** Default: process.stdin.isTTY. tmux attach needs a terminal. */
  isTty?: boolean;
  /** Max wait for tmux to list the client before setting destroy-unattached. Default 5000 ms. */
  attachTimeoutMs?: number;
}

const inheritSpawn = (argv: readonly string[], env: Record<string, string>): AttachProcess =>
  Bun.spawn([...argv], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

export async function attachCommand(ctx: CliContext, argv: readonly string[], deps: AttachDeps = {}): Promise<number> {
  const args = parseArgs(argv, { "no-open": "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(ATTACH_USAGE);
    return EXIT.ok;
  }
  const [ref] = expectPositionals(args, 1, 1, "ccx attach <thread> [--no-open]") as [string];
  const { id, window } = await resolveTarget(ctx, ref);
  return attachThread(ctx, id, window, { open: !boolFlag(args, "no-open") }, deps);
}

export async function sshAttachCommand(
  ctx: CliContext,
  argv: readonly string[],
  deps: AttachDeps = {},
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    ctx.io.out(SSH_ATTACH_USAGE);
    return EXIT.ok;
  }
  if (argv.length) throw new CliError(`usage: ccx ssh-attach (unexpected "${argv[0]}")`, EXIT.usage);
  const original = ctx.env.SSH_ORIGINAL_COMMAND ?? "";
  const match = SSH_ORIGINAL_COMMAND.exec(original);
  if (!match) throw new CliError("ssh-attach: only `attach <thread id>` is allowed", EXIT.usage);
  const id = match[1] as string;
  return attachThread(ctx, id, id, { open: true }, deps);
}

async function resolveTarget(ctx: CliContext, ref: string): Promise<{ id: string; window: string }> {
  if (LANE_ID_RE.test(ref)) return { id: ref, window: ref };
  if (FULL_THREAD_ID.test(ref)) {
    // Works without the daemon: the window is named by the thread id.
    try {
      const thread = (await ctx.client().state()).threads.find((t) => t.id === ref);
      return { id: ref, window: thread?.tmuxWindow ?? ref };
    } catch {
      return { id: ref, window: ref };
    }
  }
  const thread = requireThread(await ctx.client().state(), ref);
  return { id: thread.id, window: thread.tmuxWindow };
}

async function attachThread(
  ctx: CliContext,
  threadId: string,
  window: string,
  opts: { open: boolean },
  deps: AttachDeps,
): Promise<number> {
  if (!(deps.isTty ?? process.stdin.isTTY === true)) {
    throw new CliError("attach needs an interactive terminal", EXIT.usage);
  }
  if (opts.open) {
    // Restarts an exited claude / re-runs a pending fork; a dormant window is released by the attach anyway.
    try {
      if (LANE_ID_RE.test(threadId)) await ctx.client().laneShell(threadId);
      else await ctx.client().open(threadId);
    } catch (err) {
      ctx.io.err(`ccx: daemon not reachable (${(err as Error).message}); attaching anyway`);
    }
  }
  const tmux =
    deps.tmux ??
    createTmuxServer({
      socket: ctx.env.CCX_TMUX_SOCKET || undefined,
      sessionName: TMUX_SESSION,
      env: ctx.env,
    });
  const clientId = `cli-${randomBytes(6).toString("hex")}`;
  let view: string;
  try {
    view = await tmux.createView(clientId, window);
  } catch (err) {
    if (err instanceof CcxError && err.code === "not_found") {
      throw new CliError(`${threadId} has no tmux window (is the daemon running? try \`ccx thread open\`)`);
    }
    throw err;
  }
  try {
    const proc = (deps.spawn ?? inheritSpawn)(tmux.attachArgv(view), tmux.attachEnv());
    let done = false;
    const exited = proc.exited.finally(() => {
      done = true;
    });
    const deadline = performance.now() + (deps.attachTimeoutMs ?? 5000);
    while (!done && performance.now() < deadline) {
      if ((await tmux.viewClients(view)) > 0) {
        await tmux.markAttached(view);
        break;
      }
      await Bun.sleep(20);
    }
    return await exited;
  } finally {
    await tmux.killView(view).catch(() => false);
  }
}
