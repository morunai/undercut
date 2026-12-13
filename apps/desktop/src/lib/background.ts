import type { Agent } from "@/protocol/types";

export interface BackgroundSummary {
  /** Running subagents and shells, longest-running first. */
  running: Agent[];
  /** Killed by a crash/restart (SPEC §4.6), newest first. */
  interrupted: Agent[];
  finished: number;
  failed: number;
}

export function summarizeBackground(agents: Agent[]): BackgroundSummary {
  const running = agents.filter((a) => a.status === "running").sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const interrupted = agents
    .filter((a) => a.status === "interrupted")
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return {
    running,
    interrupted,
    finished: agents.filter((a) => a.status === "done").length,
    failed: agents.filter((a) => a.status === "failed").length,
  };
}
