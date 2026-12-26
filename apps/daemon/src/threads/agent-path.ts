/**
 * Where Claude Code lists a running subagent: in the order they were started, an agent's own agents only below that
 * agent. One that has ended stays listed while an agent of its own runs.
 */
import type { Agent } from "@ccx/protocol";
import type { AgentStep } from "../tmux/inject";

/** The way from the conversation to the agent `id`; undefined when it does not run. */
export function agentPath(agents: readonly Agent[], id: string): AgentStep[] | undefined {
  const byClaudeId = new Map(agents.flatMap((a) => (a.agentId ? [[a.agentId, a] as const] : [])));
  const parent = (a: Agent) => (a.parentAgentId ? byClaudeId.get(a.parentAgentId) : undefined);
  const line = (a: Agent) => {
    const up: Agent[] = [];
    for (let at: Agent | undefined = a; at && !up.includes(at); at = parent(at)) up.unshift(at);
    return up;
  };
  const listed = new Set(agents.filter((a) => a.status === "running").flatMap(line));
  const agent = agents.find((a) => a.id === id);
  if (agent?.status !== "running") return undefined;
  return line(agent).map((step) => ({
    label: step.label,
    row: [...listed]
      .filter((a) => parent(a) === parent(step))
      .sort((a, b) => a.startedAt - b.startedAt)
      .indexOf(step),
  }));
}
