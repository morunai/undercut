/**
 * AgentTracker: ADR 0001 D19–D21 (as accepted: Q3, Q16) for both signal sources, hooks and transcripts.
 *
 * Rows are keyed by the Agent/Task/background-Bash `tool_use_id`, or `agent:<agentId>` for agents that
 * have none (workflow and named/revived agents, Q16). Every signal is idempotent, so a hook and the
 * transcript line describing the same fact can both be applied. Signals that name a row not yet known
 * (SubagentStart before PostToolUse in the same ms, a notification before its tool_result) are buffered
 * and replayed when the row or its id appears.
 *
 * Lifecycle: starting (PreToolUse) → running (PostToolUse async_launched / SubagentStart) → terminal:
 *   done | failed | stopped | interrupted from a terminal `<task-notification>` (completed / failed /
 *   stopped / killed), PostToolUse `completed` (foreground agent), `background_tasks[]` reconciliation
 *   (missing → done), the shell `.output` trailer, `meta.json finished` (Q16 rows only), or D21
 *   interruptOpen. SubagentStop only sets turnEndedAt (Q3), except for a workflow's agents: it closes those, and
 *   reconciliation leaves them open while the snapshot lists a workflow (isWorkflowAgentPath). A later SubagentStart
 *   reopens the row.
 */
import type { Agent, AgentKind, AgentStatus } from "@ccx/protocol";
import { systemClock } from "../clock";
import type { AgentPatch, AgentSignal, AgentTracker, BusEventType, Clock, EventBus, Store } from "../interfaces";
import { exitCodeFromSummary, notificationKey } from "../transcripts/normalize";
import { isWorkflowAgentPath, subagentTranscriptPath } from "../transcripts/paths";

export type AgentStore = Pick<
  Store,
  "getAgent" | "listAgents" | "upsertAgent" | "updateAgent" | "markRunningAgentsInterrupted" | "getSession"
>;

export interface AgentTrackerDeps {
  store: AgentStore;
  bus: Pick<EventBus, "publish">;
  clock?: Clock;
  log?: (message: string, err?: unknown) => void;
  /** How long an unmatched signal waits for its row (ms). Default 10 min. */
  bufferTtlMs?: number;
}

export const OPEN_AGENT_STATUSES: readonly AgentStatus[] = ["starting", "running"];
const TERMINAL: ReadonlySet<AgentStatus> = new Set(["done", "failed", "stopped", "interrupted"]);
const isOpen = (a: Agent): boolean => a.status === "starting" || a.status === "running";

/** D20: `<status>` of a terminal notification → Agent.status. */
export const NOTIFICATION_STATUS: Readonly<Record<string, AgentStatus>> = {
  completed: "done",
  failed: "failed",
  stopped: "stopped",
  killed: "interrupted",
};

export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);
const LABEL_MAX = 200;
const DEDUPE_MAX = 5000;

/** D19: which tool calls create rows. */
export function agentKindForTool(toolName: string, input: Record<string, unknown>): AgentKind | undefined {
  if (SUBAGENT_TOOLS.has(toolName)) return "subagent";
  if (toolName === "Bash" && input.run_in_background === true) return "shell";
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

function label(kind: AgentKind, toolName: string, input: Record<string, unknown>): string {
  const raw = str(input.description) ?? (kind === "shell" ? str(input.command) : undefined) ?? toolName;
  const one = raw.replace(/\s+/g, " ").trim();
  return one.length > LABEL_MAX ? `${one.slice(0, LABEL_MAX - 1)}…` : one;
}

type Buffered = { signal: AgentSignal; queuedAt: number };

export class DefaultAgentTracker implements AgentTracker {
  private readonly store: AgentStore;
  private readonly bus: Pick<EventBus, "publish">;
  private readonly clock: Clock;
  private readonly log: (message: string, err?: unknown) => void;
  private readonly ttl: number;
  private readonly buffer = new Map<string, Buffered[]>();
  private readonly seenNotifications = new Set<string>();
  private readonly loggedOnce = new Set<string>();

  constructor(deps: AgentTrackerDeps) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => {});
    this.ttl = deps.bufferTtlMs ?? 10 * 60_000;
  }

  apply(signal: AgentSignal): Agent[] {
    this.prune();
    const changed = new Map<string, Agent>();
    this.applyInto(signal, changed);
    return [...changed.values()];
  }

  interruptOpen(filter: { threadId?: string; sessionId?: string }, at: number): Agent[] {
    const rows = this.store.markRunningAgentsInterrupted(at, filter);
    for (const a of rows) this.publish("agent.ended", a);
    if (filter.sessionId) {
      // Nothing buffered for an ended session can still match a live row.
      for (const [key, list] of this.buffer) {
        const kept = list.filter((b) => b.signal.sessionId !== filter.sessionId);
        if (kept.length === 0) this.buffer.delete(key);
        else this.buffer.set(key, kept);
      }
    }
    return rows;
  }

  /** Number of buffered (unmatched) signals; for tests and diagnostics. */
  get bufferedCount(): number {
    let n = 0;
    for (const l of this.buffer.values()) n += l.length;
    return n;
  }

  // --- dispatch ----------------------------------------------------------------------------------

  private applyInto(signal: AgentSignal, changed: Map<string, Agent>): void {
    switch (signal.kind) {
      case "tool_use":
        this.onToolUse(signal, changed);
        return;
      case "tool_result":
        this.onToolResult(signal, changed);
        return;
      case "agent_doing":
        for (const a of this.store.listAgents({ agentId: signal.agentId, sessionId: signal.sessionId })) {
          if (isOpen(a)) this.patch(a, { doing: signal.doing }, changed);
        }
        return;
      case "subagent_start":
        this.onSubagentStart(signal, changed);
        return;
      case "subagent_stop":
        this.onSubagentStop(signal, changed);
        return;
      case "background_tasks":
        this.onBackgroundTasks(signal, changed);
        return;
      case "task_notification":
        this.onNotification(signal, changed);
        return;
      case "agent_meta":
        this.onMeta(signal, changed);
        return;
      case "shell_trailer":
        this.onTrailer(signal, changed);
        return;
    }
  }

  private onToolUse(s: Extract<AgentSignal, { kind: "tool_use" }>, changed: Map<string, Agent>): void {
    const kind = agentKindForTool(s.toolName, s.input);
    if (!kind) return;
    const existing = this.store.getAgent(s.toolUseId);
    if (existing) {
      // Same call seen again (hook + transcript, or a fork's copied history): never move it.
      const patch: AgentPatch = {};
      if (s.parentAgentId && !existing.parentAgentId) patch.parentAgentId = s.parentAgentId;
      this.patch(existing, patch, changed);
    } else {
      const agent: Agent = {
        id: s.toolUseId,
        threadId: s.threadId,
        sessionId: s.sessionId,
        kind,
        label: label(kind, s.toolName, s.input),
        status: "starting",
        startedAt: s.at,
      };
      if (s.parentAgentId) agent.parentAgentId = s.parentAgentId;
      const type = kind === "subagent" ? str(s.input.subagent_type) : undefined;
      if (type) agent.agentType = type;
      this.insert(agent, changed);
    }
    this.drain(`tool:${s.toolUseId}`, changed);
  }

  private onToolResult(s: Extract<AgentSignal, { kind: "tool_result" }>, changed: Map<string, Agent>): void {
    const a = this.store.getAgent(s.toolUseId);
    if (!a) {
      this.enqueue(`tool:${s.toolUseId}`, s);
      return;
    }
    const patch: AgentPatch = {};
    if (s.agentId && a.agentId !== s.agentId) patch.agentId = s.agentId;
    if (s.backgroundTaskId && a.backgroundTaskId !== s.backgroundTaskId) patch.backgroundTaskId = s.backgroundTaskId;
    const output = s.outputFile ?? s.backgroundOutputPath;
    if (output && a.outputPath !== output) patch.outputPath = output;
    if (a.kind === "subagent" && s.agentId && s.transcriptPath && !a.transcriptPath) {
      patch.transcriptPath = subagentTranscriptPath(s.transcriptPath, a.sessionId, s.agentId);
    }
    if (isOpen(a)) {
      if (a.kind === "subagent") {
        if (s.status === "completed") {
          // Foreground agent: PostToolUse right after SubagentStop, no notification follows (D20).
          patch.status = "done";
          patch.endedAt = s.at;
        } else if (s.status === undefined && !s.agentId) {
          // Neither completed nor launched in the background: the user pressed Esc or denied it. Nothing follows,
          // and the row may have its id from meta.json already, so close it here or the thread looks busy.
          patch.status = "interrupted";
          patch.endedAt = s.at;
        } else {
          if (s.status === "forked")
            this.once("forked", `agent ${a.id}: toolUseResult.status "forked" treated as async (Q16)`);
          if (a.status === "starting") patch.status = "running";
        }
      } else if (s.backgroundTaskId) {
        if (a.status === "starting") patch.status = "running";
      } else if (s.status === undefined) {
        // run_in_background was requested but the command finished in the foreground.
        patch.status = "done";
        patch.endedAt = s.at;
      }
    }
    const updated = this.patch(a, patch, changed) ?? a;
    if (updated.agentId) {
      this.drain(`agent:${updated.agentId}`, changed);
      this.drain(`task:${updated.agentId}`, changed);
    }
    if (updated.backgroundTaskId) this.drain(`task:${updated.backgroundTaskId}`, changed);
  }

  private onSubagentStart(s: Extract<AgentSignal, { kind: "subagent_start" }>, changed: Map<string, Agent>): void {
    const rows = this.store.listAgents({ agentId: s.agentId });
    if (rows.length === 0) {
      this.enqueue(`agent:${s.agentId}`, s);
      return;
    }
    for (const a of rows) {
      const patch: AgentPatch = {};
      if (s.agentType && !a.agentType) patch.agentType = s.agentType;
      if (isOpen(a)) {
        if (a.status === "starting") patch.status = "running";
        if (a.turnEndedAt !== undefined) patch.turnEndedAt = null;
      } else if (s.at > (a.endedAt ?? 0)) {
        // D20: an agent resumed after it finished notifies again; reopen it.
        patch.status = "running";
        patch.endedAt = null;
        patch.turnEndedAt = null;
      }
      this.patch(a, patch, changed);
    }
  }

  private onSubagentStop(s: Extract<AgentSignal, { kind: "subagent_stop" }>, changed: Map<string, Agent>): void {
    const rows = this.store.listAgents({ agentId: s.agentId });
    if (rows.length === 0) {
      this.enqueue(`agent:${s.agentId}`, s);
      return;
    }
    for (const a of rows) {
      // Q3: the agent's turn ended; not a close signal, except for a workflow's agent (nothing else follows).
      const patch: AgentPatch = {};
      if (isOpen(a) && isWorkflowAgentPath(s.transcriptPath ?? a.transcriptPath)) {
        patch.status = "done";
        // The row starts when the agent's file was seen, which can be after a quick agent's end.
        patch.endedAt = Math.max(s.at, a.startedAt);
      }
      if (isOpen(a) && a.turnEndedAt !== s.at) patch.turnEndedAt = s.at;
      if (s.transcriptPath && !a.transcriptPath) patch.transcriptPath = s.transcriptPath;
      this.patch(a, patch, changed);
    }
  }

  private onBackgroundTasks(s: Extract<AgentSignal, { kind: "background_tasks" }>, changed: Map<string, Agent>): void {
    const listed = new Map(s.tasks.map((t) => [t.id, t]));
    const workflowRuns = s.tasks.some((t) => t.type === "workflow" && !NOTIFICATION_STATUS[t.status ?? ""]);
    for (const a of this.store.listAgents({ sessionId: s.sessionId, status: OPEN_AGENT_STATUSES })) {
      const key = a.kind === "shell" ? a.backgroundTaskId : a.agentId;
      // Rows without their id yet (PostToolUse not seen) cannot be compared.
      if (!key || a.startedAt > s.at) continue;
      if (listed.has(key)) {
        if (a.status === "starting") this.patch(a, { status: "running" }, changed);
      } else if (!(workflowRuns && isWorkflowAgentPath(a.transcriptPath))) {
        // D20 reconciliation: the task is no longer running and its notification was missed (or will
        // correct the status when it is read).
        this.patch(a, { status: "done", endedAt: s.at }, changed);
      }
    }
  }

  private onNotification(s: Extract<AgentSignal, { kind: "task_notification" }>, changed: Map<string, Agent>): void {
    const n = s.notification;
    const key = `${s.sessionId}|${notificationKey(n)}`;
    if (this.seenNotifications.has(key)) return;
    const rows = this.findForTask(n.taskId, n.toolUseId, s.sessionId);
    if (rows.length === 0) {
      this.enqueue(`task:${n.taskId}`, s);
      if (n.toolUseId) this.enqueue(`tool:${n.toolUseId}`, s);
      return;
    }
    this.remember(key);
    const status = NOTIFICATION_STATUS[n.status];
    for (const a of rows) {
      const patch: AgentPatch = {};
      if (n.summary && a.summary !== n.summary) patch.summary = n.summary;
      if (status) {
        if (a.kind === "shell") {
          const code = exitCodeFromSummary(n.summary);
          if (code !== undefined && a.exitCode !== code) patch.exitCode = code;
        }
        if (isOpen(a)) {
          if (s.at < a.startedAt) continue; // replay of an older notification
          patch.status = status;
          patch.endedAt = s.at;
        } else if (a.status !== status) {
          // A reconciliation/interrupt guess is corrected by the authoritative notification.
          patch.status = status;
        }
      } else {
        this.once(`status:${n.status}`, `task-notification status "${n.status}" is not terminal; row left open`);
      }
      this.patch(a, patch, changed);
    }
  }

  private onMeta(s: Extract<AgentSignal, { kind: "agent_meta" }>, changed: Map<string, Agent>): void {
    const rowId = s.meta.toolUseId ?? `agent:${s.agentId}`;
    const a = this.store.getAgent(rowId) ?? this.store.listAgents({ agentId: s.agentId })[0];
    const terminal: AgentStatus | undefined = s.meta.stoppedByUser ? "stopped" : s.meta.finished ? "done" : undefined;
    if (!a) {
      const threadId = this.store.getSession(s.sessionId)?.threadId;
      if (!threadId) return; // unclaimed session: no thread to attach the row to
      const agent: Agent = {
        id: rowId,
        threadId,
        sessionId: s.sessionId,
        kind: "subagent",
        label: label("subagent", "Agent", { description: s.meta.description ?? s.meta.agentType ?? s.agentId }),
        status: terminal ?? "running",
        startedAt: s.at,
        agentId: s.agentId,
        transcriptPath: s.transcriptPath,
      };
      if (terminal) agent.endedAt = s.at;
      if (s.meta.agentType) agent.agentType = s.meta.agentType;
      if (s.parentAgentId) agent.parentAgentId = s.parentAgentId;
      if (s.meta.workflow) agent.workflow = s.meta.workflow;
      this.insert(agent, changed);
      this.drain(`agent:${s.agentId}`, changed);
      this.drain(`task:${s.agentId}`, changed);
      return;
    }
    const patch: AgentPatch = {};
    if (!a.agentId) patch.agentId = s.agentId;
    if (s.meta.agentType && !a.agentType) patch.agentType = s.meta.agentType;
    if (!a.transcriptPath) patch.transcriptPath = s.transcriptPath;
    if (s.meta.workflow && !a.workflow) patch.workflow = s.meta.workflow;
    if (s.parentAgentId && !a.parentAgentId) patch.parentAgentId = s.parentAgentId;
    // meta.json `finished` only corroborates rows that have a tool_use_id (subagents report §6); it is the
    // close rule for Q16 rows, which have no notification key besides the agent id.
    if (terminal && isOpen(a) && a.id.startsWith("agent:")) {
      patch.status = terminal;
      patch.endedAt = s.at;
    }
    this.patch(a, patch, changed);
    if (patch.agentId) {
      this.drain(`agent:${s.agentId}`, changed);
      this.drain(`task:${s.agentId}`, changed);
    }
  }

  private onTrailer(s: Extract<AgentSignal, { kind: "shell_trailer" }>, changed: Map<string, Agent>): void {
    for (const a of this.store.listAgents({ backgroundTaskId: s.backgroundTaskId })) {
      if (!isOpen(a)) continue;
      const patch: AgentPatch = { endedAt: s.at };
      if (s.killed) patch.status = "interrupted";
      else patch.status = s.exitCode === undefined || s.exitCode === 0 ? "done" : "failed";
      if (s.exitCode !== undefined) patch.exitCode = s.exitCode;
      this.patch(a, patch, changed);
    }
  }

  // --- helpers -----------------------------------------------------------------------------------

  private findForTask(taskId: string, toolUseId: string | undefined, sessionId: string): Agent[] {
    const byId = new Map<string, Agent>();
    for (const a of this.store.listAgents({ agentId: taskId })) byId.set(a.id, a);
    for (const a of this.store.listAgents({ backgroundTaskId: taskId })) byId.set(a.id, a);
    if (toolUseId) {
      const a = this.store.getAgent(toolUseId);
      if (a) byId.set(a.id, a);
    }
    const rows = [...byId.values()];
    const same = rows.filter((a) => a.sessionId === sessionId);
    return same.length > 0 ? same : rows;
  }

  private insert(agent: Agent, changed: Map<string, Agent>): Agent {
    const saved = this.store.upsertAgent(agent);
    changed.set(saved.id, saved);
    this.publish("agent.started", saved);
    if (TERMINAL.has(saved.status)) this.publish("agent.ended", saved);
    return saved;
  }

  /** Applies only the fields that differ; publishes agent.updated, or agent.ended on open → terminal. */
  private patch(a: Agent, patch: AgentPatch, changed: Map<string, Agent>): Agent | undefined {
    const diff: AgentPatch = {};
    let any = false;
    for (const [k, v] of Object.entries(patch) as [keyof AgentPatch, AgentPatch[keyof AgentPatch]][]) {
      if (v === undefined) continue;
      const current = (a as unknown as Record<string, unknown>)[k];
      if ((v === null && current === undefined) || v === current) continue;
      (diff as Record<string, unknown>)[k] = v;
      any = true;
    }
    if (!any) return undefined;
    const updated = this.store.updateAgent(a.id, diff);
    changed.set(updated.id, updated);
    this.publish(isOpen(a) && TERMINAL.has(updated.status) ? "agent.ended" : "agent.updated", updated);
    return updated;
  }

  private publish(type: Extract<BusEventType, "agent.started" | "agent.updated" | "agent.ended">, agent: Agent): void {
    try {
      this.bus.publish(type, { agent }, agent.threadId);
    } catch (err) {
      this.log(`publish ${type} failed`, err);
    }
  }

  private enqueue(key: string, signal: AgentSignal): void {
    const list = this.buffer.get(key) ?? [];
    list.push({ signal, queuedAt: this.clock.now() });
    this.buffer.set(key, list);
  }

  private drain(key: string, changed: Map<string, Agent>): void {
    const list = this.buffer.get(key);
    if (!list) return;
    this.buffer.delete(key);
    for (const b of list) this.applyInto(b.signal, changed);
  }

  private prune(): void {
    const cutoff = this.clock.now() - this.ttl;
    for (const [key, list] of this.buffer) {
      const kept = list.filter((b) => b.queuedAt >= cutoff);
      if (kept.length === 0) this.buffer.delete(key);
      else if (kept.length !== list.length) this.buffer.set(key, kept);
    }
  }

  private remember(key: string): void {
    this.seenNotifications.add(key);
    if (this.seenNotifications.size > DEDUPE_MAX) {
      const first = this.seenNotifications.values().next().value;
      if (first !== undefined) this.seenNotifications.delete(first);
    }
  }

  private once(key: string, message: string): void {
    if (this.loggedOnce.has(key)) return;
    this.loggedOnce.add(key);
    this.log(message);
  }
}
