import type { Agent } from "@ccx/protocol";

export interface BackgroundSummary {
  /** Starting and running subagents and shells, longest-running first. */
  running: Agent[];
  /** Killed by a crash/restart (SPEC §4.6) or stopped, newest first. */
  interrupted: Agent[];
  finished: number;
  failed: number;
}

export const isLive = (a: Agent) => a.status === "running" || a.status === "starting";

export function summarizeBackground(agents: Agent[]): BackgroundSummary {
  const running = agents.filter(isLive).sort((a, b) => a.startedAt - b.startedAt);
  const interrupted = agents
    .filter((a) => a.status === "interrupted" || a.status === "stopped")
    .sort((a, b) => b.startedAt - a.startedAt);
  return {
    running,
    interrupted,
    finished: agents.filter((a) => a.status === "done").length,
    failed: agents.filter((a) => a.status === "failed").length,
  };
}
