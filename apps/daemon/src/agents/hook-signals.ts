/**
 * Hook payload → AgentSignal[] (ADR 0001 D19–D21, §3.4). For HookIngest: call
 * `tracker.apply(s)` for each signal returned; on SessionEnd call the pipeline's interruptSession
 * (D21, re-reads the jsonl first) instead.
 *
 * Payload fields relied on (2.1.346, fixtures/poc/subagents/hooks-*.jsonl):
 *   PreToolUse   tool_name, tool_use_id, tool_input, agent_id? (nested agents)
 *   PostToolUse  tool_use_id, tool_name, tool_response{status, agentId, outputFile, backgroundTaskId,
 *                backgroundOutputPath}, transcript_path (real path, D2)
 *   SubagentStart agent_id, agent_type        SubagentStop agent_id, agent_transcript_path, background_tasks[]
 *   Stop         background_tasks[]
 */
import type { HookEventName } from "@ccx/protocol";
import type { AgentSignal } from "../interfaces";
import { agentKindForTool } from "./tracker";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function backgroundTasks(
  payload: Obj,
): { id: string; type: string; status?: string; description?: string }[] | undefined {
  if (!Array.isArray(payload.background_tasks)) return undefined;
  const out: { id: string; type: string; status?: string; description?: string }[] = [];
  for (const t of payload.background_tasks) {
    if (!isObj(t)) continue;
    const id = str(t.id);
    if (!id) continue;
    const task: { id: string; type: string; status?: string; description?: string } = { id, type: str(t.type) ?? "" };
    const status = str(t.status);
    if (status) task.status = status;
    const description = str(t.description);
    if (description) task.description = description;
    out.push(task);
  }
  return out;
}

/**
 * Signals for one hook. `threadId` is the thread the hook maps to (D8); without it only signals that
 * need no thread (they address existing rows) are produced. `sessionId` defaults to payload.session_id.
 */
export function agentSignalsFromHook(
  event: HookEventName,
  payload: Record<string, unknown>,
  ctx: { threadId?: string; at: number },
): AgentSignal[] {
  const sessionId = str(payload.session_id);
  if (!sessionId) return [];
  const at = ctx.at;
  switch (event) {
    case "PreToolUse": {
      const toolUseId = str(payload.tool_use_id);
      const toolName = str(payload.tool_name);
      const input = isObj(payload.tool_input) ? payload.tool_input : {};
      if (!ctx.threadId || !toolUseId || !toolName || !agentKindForTool(toolName, input)) return [];
      const s: AgentSignal = { kind: "tool_use", threadId: ctx.threadId, sessionId, toolUseId, toolName, input, at };
      const parent = str(payload.agent_id);
      if (parent) s.parentAgentId = parent;
      return [s];
    }
    case "PostToolUse": {
      const toolUseId = str(payload.tool_use_id);
      const toolName = str(payload.tool_name);
      const input = isObj(payload.tool_input) ? payload.tool_input : {};
      if (!toolUseId || !toolName || !agentKindForTool(toolName, input)) return [];
      const r = isObj(payload.tool_response) ? payload.tool_response : {};
      const s: Extract<AgentSignal, { kind: "tool_result" }> = { kind: "tool_result", sessionId, toolUseId, at };
      const status = str(r.status);
      if (status) s.status = status;
      const agentId = str(r.agentId);
      if (agentId) s.agentId = agentId;
      const outputFile = str(r.outputFile);
      if (outputFile) s.outputFile = outputFile;
      const bg = str(r.backgroundTaskId);
      if (bg) s.backgroundTaskId = bg;
      const bgPath = str(r.backgroundOutputPath);
      if (bgPath) s.backgroundOutputPath = bgPath;
      const tp = str(payload.transcript_path);
      if (tp) s.transcriptPath = tp;
      return [s];
    }
    case "SubagentStart": {
      const agentId = str(payload.agent_id);
      if (!agentId) return [];
      const s: AgentSignal = { kind: "subagent_start", sessionId, agentId, at };
      const type = str(payload.agent_type);
      if (type) s.agentType = type;
      return [s];
    }
    case "SubagentStop": {
      const out: AgentSignal[] = [];
      const agentId = str(payload.agent_id);
      if (agentId) {
        const s: AgentSignal = { kind: "subagent_stop", sessionId, agentId, at };
        const tp = str(payload.agent_transcript_path);
        if (tp) s.transcriptPath = tp;
        out.push(s);
      }
      const tasks = backgroundTasks(payload);
      if (tasks) out.push({ kind: "background_tasks", sessionId, tasks, at });
      return out;
    }
    case "Stop": {
      const tasks = backgroundTasks(payload);
      return tasks ? [{ kind: "background_tasks", sessionId, tasks, at }] : [];
    }
    default:
      return [];
  }
}
