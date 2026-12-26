/**
 * A handoff that the end of the daemon (or of tmux) cut short, as recovery finds it (recovery/reconcile.ts): Thread.handoff
 * still says `starting`. When the other agent runs or has the text, it goes on and Handoffs notices. Else the thread is
 * back with the first agent, whose conversation nothing has touched, and says so.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Thread } from "@ccx/protocol";
import type { Store } from "../interfaces";
import { DEFAULT_AGENT } from "../store/rows";

const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** The thread as it is from now on; undefined: nothing to do. `runs`: something other than a placeholder is in its window. */
export async function recoverHandoff(
  deps: { store: Pick<Store, "updateThread" | "getSession" | "updateSession">; ccxHome: string },
  thread: Thread,
  runs: boolean,
  arrived: () => Promise<boolean>,
): Promise<Thread | undefined> {
  const { handoff } = thread;
  if (handoff?.state !== "starting") return undefined;
  const changed = (thread.agent ?? DEFAULT_AGENT) === handoff.to;
  if (changed && (runs || (await arrived()))) return undefined;
  dropPrompts(deps.ccxHome, thread.id);
  const first = NAMES[handoff.from] ?? handoff.from;
  const error = `Undercut was restarted before ${NAMES[handoff.to] ?? handoff.to} took over. ${first} still has the thread.`;
  if (deps.store.getSession(handoff.sessionId)) {
    deps.store.updateSession(handoff.sessionId, { endedAt: null, endReason: null });
  }
  return deps.store.updateThread(thread.id, {
    ...(changed ? { agent: handoff.from, activeSessionId: handoff.sessionId } : {}),
    handoff: { ...handoff, state: "failed", error },
  });
}

/** The text of a start that did not happen (threads/launch.ts withPrompt). */
function dropPrompts(ccxHome: string, threadId: string): void {
  const dir = join(ccxHome, "prompts");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // there never was one
  }
  for (const name of names) if (name.startsWith(`${threadId}-`)) rmSync(join(dir, name), { force: true });
}
