/**
 * What an agent's own tools may touch: threads of its own agent only. Each agent sends what it reads to its own company, so
 * without this a Codex that looks at the other threads would hand conversations with Claude to OpenAI, and the other way
 * round, and nobody was asked. Work goes from one agent to another only by the user's handoff (handoff/service.ts).
 *
 * Whose request it is: packages/mcp names its thread with every call (`X-Ccx-Thread-Id`), and the `ccx` command says when it
 * runs in an agent's shell (`X-Ccx-Agent`). There is no setting. What an agent can read from the disk by itself is a matter
 * of its sandbox, not of this.
 */
import type { CreateThreadRequest, Event, StateSnapshot, Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Store } from "../interfaces";
import type { AuditLog } from "../permissions/audit";
import { DEFAULT_AGENT } from "../store/rows";

export interface AgentWallDeps {
  store: Pick<Store, "getThread" | "listThreads" | "getSession" | "getPermission" | "getTerminal">;
  audit?: AuditLog;
}

const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };
const nameOf = (agent: string): string => NAMES[agent] ?? agent;
const agentOf = (of: { agent?: string }): string => of.agent ?? DEFAULT_AGENT;

/** What stands behind /v1/ in the paths that name something of a thread's (threadOf, and the event stream). */
const KINDS: ReadonlySet<string> = new Set(["threads", "terminals", "permissions", "events"]);

export class AgentWall {
  constructor(private readonly deps: AgentWallDeps) {}

  /** The agent of the thread a request names as its own. */
  agentOf(callerId: string): string | undefined {
    const caller = this.deps.store.getThread(callerId);
    return caller && agentOf(caller);
  }

  /** Whether check() has anything to look up for this URL: not for the hooks, which come many times a second. */
  concerns(url: URL): boolean {
    return KINDS.has(url.pathname.split("/")[2] ?? "") || Boolean(url.searchParams.get("sessionId"));
  }

  /** Refuses a request of `agent` for something of another agent's. */
  check(agent: string, url: URL): void {
    const { store } = this.deps;
    const [, , kind, id = ""] = url.pathname.split("/");
    // A thread that was handed over also has the conversation with its first agent.
    const session = store.getSession(url.searchParams.get("sessionId") ?? "");
    const of = [threadOf(store, kind, id), session, ...(kind === "events" ? store.listThreads() : [])];
    for (const found of of) {
      if (!found || agentOf(found) === agent) continue;
      const other = nameOf(agentOf(found));
      const reason =
        `This is a conversation with ${other}. You are ${nameOf(agent)}, and cannot read, message or fork it. ` +
        "Ask the user to hand this over if you need it.";
      this.refuse(agent, kind === "events" ? undefined : id, reason);
    }
  }

  /** Whether an event is about a thread or a conversation of another agent's. */
  hides(agent: string, event: Pick<Event, "threadId" | "payload">): boolean {
    const { store } = this.deps;
    const { sessionId } = event.payload as { sessionId?: unknown };
    const session = typeof sessionId === "string" ? store.getSession(sessionId) : undefined;
    return [store.getThread(event.threadId ?? ""), session].some((of) => of && agentOf(of) !== agent);
  }

  /** A new thread is of the agent that starts it, which need not say so. */
  started(agent: string, req: Pick<CreateThreadRequest, "agent" | "kind">): Pick<CreateThreadRequest, "agent"> {
    if (req.kind === "terminal") return {};
    if (req.agent !== undefined && req.agent !== agent) {
      const name = nameOf(agent);
      this.refuse(
        agent,
        undefined,
        `You are ${name}, and can only start threads of ${name}. Ask the user to start this one.`,
      );
    }
    return agent === DEFAULT_AGENT ? {} : { agent };
  }

  private refuse(agent: string, to: string | undefined, reason: string): never {
    this.deps.audit?.write({ kind: "mcp.denied", actor: { credential: "local" }, op: "agent", agent, to, reason });
    throw new CcxError("forbidden", reason);
  }

  /** The state for an agent: of another agent's threads, that they are there and what they do, not what about. */
  seen(agent: string, state: StateSnapshot): StateSnapshot {
    const own = (of: { agent?: string }) => agentOf(of) === agent;
    if (state.threads.every(own) && state.sessions.every(own)) return state;
    const others = new Set(state.threads.flatMap((t) => (own(t) ? [] : [t.id])));
    const mine = <T extends { threadId?: string }>(list: T[]): T[] =>
      list.filter((x) => x.threadId === undefined || !others.has(x.threadId));
    const { recovery: _titles, ...rest } = state;
    return {
      ...rest,
      threads: state.threads.map((t) => (own(t) ? t : bare(t))),
      sessions: mine(state.sessions).filter(own),
      agents: mine(state.agents),
      permissions: mine(state.permissions),
      statuslines: mine(state.statuslines),
      ...(state.activities ? { activities: mine(state.activities) } : {}),
      ...(state.pullRequests ? { pullRequests: mine(state.pullRequests) } : {}),
      ...(state.waits ? { waits: mine(state.waits) } : {}),
      ...(state.terminals ? { terminals: mine(state.terminals) } : {}),
    };
  }
}

/** The thread a path is about: its own, its child terminal's, or the one that asks for a permission. */
function threadOf(store: AgentWallDeps["store"], kind: string | undefined, id: string): Thread | undefined {
  if (kind === "threads") return store.getThread(id);
  const of =
    kind === "terminals" ? store.getTerminal(id) : kind === "permissions" ? store.getPermission(id) : undefined;
  return of && store.getThread(of.threadId);
}

function bare(t: Thread): Thread {
  const { id, projectId, parentThreadId, groupId, kind, status, tmuxWindow, pinned, createdAt, updatedAt, agent } = t;
  return {
    ...{ id, projectId, kind, status, tmuxWindow, pinned, createdAt, updatedAt, sessionIds: [] },
    title: `Thread of ${nameOf(agentOf(t))}`,
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(agent ? { agent } : {}),
  };
}
