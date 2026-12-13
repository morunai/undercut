/** `ccx lanes [thread]` (ADR 0003): git worktrees observed inside workspace projects. */
import { boolFlag, expectPositionals, parseArgs } from "./args";
import type { CliContext } from "./context";
import { EXIT } from "./errors";
import { laneLine } from "./format";
import { FULL_THREAD_ID, requireThread } from "./resolve";

export const LANES_USAGE = `usage: ccx lanes [thread] [--json]

  List the lanes of workspace projects: git worktrees the claude sessions created in the child repos
  (observed only; ccx never creates or removes them). With <thread>, only the lanes attributed to it.
  Open a shell in one with \`ccx attach <lane id>\`.

<thread> is a thread id, a unique id prefix, or an exact title.`;

export async function lanesCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean" });
  if (boolFlag(args, "help")) {
    ctx.io.out(LANES_USAGE);
    return EXIT.ok;
  }
  const [ref] = expectPositionals(args, 0, 1, "ccx lanes [thread] [--json]");
  let threadId: string | undefined;
  if (ref !== undefined) {
    threadId = FULL_THREAD_ID.test(ref) ? ref : requireThread(await ctx.client().state(), ref).id;
  }
  const { lanes } = await ctx.client().lanes(threadId ? { threadId } : {});
  if (boolFlag(args, "json")) {
    ctx.io.out(JSON.stringify(lanes));
    return EXIT.ok;
  }
  if (!lanes.length) ctx.io.out(threadId ? `no lanes for ${threadId}` : "no lanes");
  for (const lane of lanes) ctx.io.out(laneLine(lane));
  return EXIT.ok;
}
