/**
 * Agent rows (ADR 0001 D19–D21, Q3, Q16): DefaultAgentTracker applies AgentSignals from hooks
 * (agentSignalsFromHook) and from transcripts (transcripts/pipeline.ts).
 */
export type { AgentSignal, AgentTracker } from "../interfaces";
export { agentSignalsFromHook } from "./hook-signals";
export {
  type AgentStore,
  type AgentTrackerDeps,
  agentKindForTool,
  DefaultAgentTracker,
  NOTIFICATION_STATUS,
  OPEN_AGENT_STATUSES,
  SUBAGENT_TOOLS,
} from "./tracker";
