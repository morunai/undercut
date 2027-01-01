/**
 * Agent rows from hooks (ADR 0001 D19–D22, Q3, Q16).
 *
 * `signalsForHook` turns one hook payload into `AgentSignal`s for whatever AgentTracker is wired.
 * `HookAgentTracker` is a complete AgentTracker over the Store for those signals (and the transcript
 * ones), used by the hook ingest when no other tracker is injected.
 */
import { dirname, join } from "node:path";
import type { Agent, AgentStatus, HookEventName } from "@ccx/protocol";
import type { AgentSignal, AgentTracker, Clock, EventBus, Store, TaskNotification } from "../interfaces";
import { singleLine } from "../text";
import { isWorkflowAgentPath } from "../transcripts/paths";
import { idOf, isPlainObject, isSyntheticPrompt, obj, type Payload, pathOf, str } from "./payload";

const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const LABEL_MAX = 200;

export interface SignalContext {
  threadId: string;
  sessionId: string;
  at: number;
}

function backgroundTasks(
  p: Payload,
): { id: string; type: string; status?: string; description?: string }[] | undefined {
  const raw = p.background_tasks;
  if (!Array.isArray(raw)) return undefined;
  const out: { id: string; type: string; status?: string; description?: string }[] = [];
  for (const t of raw) {
    if (!isPlainObject(t)) continue;
    const id = idOf(t, "id");
    const type = str(t, "type", 64);
    if (!id || !type) continue;
    const status = str(t, "status", 64);
    const description = str(t, "description", 1000);
    out.push({ id, type, ...(status ? { status } : {}), ...(description ? { description } : {}) });
  }
  return out;
}

/** D22: only a prompt that *is* a `<task-notification>` (Claude Code enqueues it); require `<task-id>`. */
export function parseTaskNotifications(prompt: string | undefined): TaskNotification[] {
  if (prompt === undefined || !prompt.trimStart().startsWith("<task-notification>")) return [];
  const out: TaskNotification[] = [];
  const tag = (body: string, name: string) => {
    const m = body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return m?.[1]?.trim() || undefined;
  };
  for (const m of prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = m[1] ?? "";
    const taskId = tag(body, "task-id");
    const status = tag(body, "status");
    if (!taskId || !status) continue;
    const toolUseId = tag(body, "tool-use-id");
    const summary = tag(body, "summary");
    const result = tag(body, "result");
    const outputFile = tag(body, "output-file");
    out.push({
      taskId,
      status,
      ...(toolUseId ? { toolUseId } : {}),
      ...(summary ? { summary } : {}),
      ...(result ? { result } : {}),
      ...(outputFile ? { outputFile } : {}),
    });
  }
  return out;
}

/** Hook payload → agent signals. Unknown shapes produce nothing (never throws). */
export function signalsForHook(event: HookEventName, p: Payload, ctx: SignalContext): AgentSignal[] {
  const { threadId, sessionId, at } = ctx;
  switch (event) {
    case "PreToolUse": {
      const toolName = str(p, "tool_name", 256);
      const toolUseId = idOf(p, "tool_use_id");
      const input = obj(p, "tool_input");
      if (!toolName || !toolUseId || !input) return [];
      const isAgent = SUBAGENT_TOOLS.has(toolName);
      // D19: shells only when the call really runs in the background (the parameter may not exist).
      const isShell = toolName === "Bash" && input.run_in_background === true;
      if (!isAgent && !isShell) return [];
      const parentAgentId = idOf(p, "agent_id");
      return [
        {
          kind: "tool_use",
          threadId,
          sessionId,
          toolUseId,
          toolName,
          input,
          ...(parentAgentId ? { parentAgentId } : {}),
          at,
        },
      ];
    }
    case "PostToolUse": {
      const toolName = str(p, "tool_name", 256);
      const toolUseId = idOf(p, "tool_use_id");
      if (!toolName || !toolUseId || !(SUBAGENT_TOOLS.has(toolName) || toolName === "Bash")) return [];
      const res = obj(p, "tool_response") ?? {};
      const status = str(res, "status", 64);
      const agentId = idOf(res, "agentId");
      const outputFile = pathOf(res, "outputFile");
      const backgroundTaskId = idOf(res, "backgroundTaskId");
      const backgroundOutputPath = pathOf(res, "backgroundOutputPath");
      const transcriptPath = pathOf(p, "transcript_path");
      return [
        {
          kind: "tool_result",
          sessionId,
          toolUseId,
          ...(status ? { status } : {}),
          ...(agentId ? { agentId } : {}),
          ...(outputFile ? { outputFile } : {}),
          ...(backgroundTaskId ? { backgroundTaskId } : {}),
          ...(backgroundOutputPath ? { backgroundOutputPath } : {}),
          ...(transcriptPath ? { transcriptPath } : {}),
          at,
        },
      ];
    }
    case "SubagentStart": {
      const agentId = idOf(p, "agent_id");
      const agentType = str(p, "agent_type", 128);
      // Internal helper agents report agent_type "" (ignored, D19/§3.4).
      if (!agentId || !agentType) return [];
      return [{ kind: "subagent_start", sessionId, agentId, agentType, at }];
    }
    case "SubagentStop": {
      const out: AgentSignal[] = [];
      const agentId = idOf(p, "agent_id");
      const agentType = str(p, "agent_type", 128);
      if (agentId && agentType) {
        const transcriptPath = pathOf(p, "agent_transcript_path");
        out.push({ kind: "subagent_stop", sessionId, agentId, ...(transcriptPath ? { transcriptPath } : {}), at });
      }
      const tasks = backgroundTasks(p);
      // Helper agents (agent_type "") are ignored entirely, their snapshot included.
      if (tasks && p.agent_type !== "") out.push({ kind: "background_tasks", sessionId, tasks, at });
      return out;
    }
    case "Stop": {
      const tasks = backgroundTasks(p);
      return tasks ? [{ kind: "background_tasks", sessionId, tasks, at }] : [];
    }
    case "UserPromptSubmit": {
      const prompt = str(p, "prompt", 2 * 1024 * 1024);
      if (!isSyntheticPrompt(prompt)) return [];
      return parseTaskNotifications(prompt).map((notification) => ({
        kind: "task_notification",
        sessionId,
        notification,
        at,
      }));
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Store-backed tracker
// ---------------------------------------------------------------------------------------------

const OPEN: readonly AgentStatus[] = ["starting", "running"];

const NOTIFICATION_STATUS: Record<string, AgentStatus> = {
  completed: "done",
  failed: "failed",
  stopped: "stopped",
  killed: "interrupted",
};

function isOpen(a: Agent): boolean {
  return OPEN.includes(a.status);
}

function label(text: string | undefined, fallback: string): string {
  const s = text ? singleLine(text) : "";
  const v = s || fallback;
  return v.length > LABEL_MAX ? `${v.slice(0, LABEL_MAX - 1)}…` : v;
}

export interface HookAgentTrackerDeps {
  store: Store;
  bus: EventBus;
  clock: Clock;
  /** How long a SubagentStart without a matching row is buffered (D19: same-ms ordering). Default 60 s. */
  bufferMs?: number;
}

export class HookAgentTracker implements AgentTracker {
  /** SubagentStart that arrived before PostToolUse attached the agentId. */
  private readonly pendingStarts = new Map<string, Extract<AgentSignal, { kind: "subagent_start" }>>();

  constructor(private readonly deps: HookAgentTrackerDeps) {}

  apply(signal: AgentSignal): Agent[] {
    switch (signal.kind) {
      case "tool_use":
        return this.toolUse(signal);
      case "tool_result":
        return this.toolResult(signal);
      case "subagent_start":
        return this.subagentStart(signal);
      case "subagent_stop":
        return this.subagentStop(signal);
      case "background_tasks":
        return this.reconcile(signal);
      case "task_notification":
        return this.notification(signal);
      case "agent_meta":
        return this.meta(signal);
      case "shell_trailer":
        return this.trailer(signal);
      case "agent_doing":
        return [];
    }
  }

  interruptOpen(filter: { threadId?: string; sessionId?: string }, at: number): Agent[] {
    const changed = this.deps.store.markRunningAgentsInterrupted(at, filter);
    for (const a of changed) this.deps.bus.publish("agent.ended", { agent: a }, a.threadId);
    return changed;
  }

  // -- signals ----------------------------------------------------------------------------------

  private toolUse(s: Extract<AgentSignal, { kind: "tool_use" }>): Agent[] {
    if (this.deps.store.getAgent(s.toolUseId)) return [];
    if (!this.deps.store.getThread(s.threadId)) return [];
    const isShell = s.toolName === "Bash";
    const description = typeof s.input.description === "string" ? s.input.description : undefined;
    const command = typeof s.input.command === "string" ? s.input.command : undefined;
    const subagentType = typeof s.input.subagent_type === "string" ? s.input.subagent_type : undefined;
    const agent: Agent = {
      id: s.toolUseId,
      threadId: s.threadId,
      sessionId: s.sessionId,
      kind: isShell ? "shell" : "subagent",
      label: isShell ? label(description ?? command, "shell") : label(description ?? subagentType, "subagent"),
      status: "starting",
      startedAt: s.at,
      ...(s.parentAgentId ? { parentAgentId: s.parentAgentId } : {}),
      ...(!isShell && subagentType ? { agentType: singleLine(subagentType).slice(0, 128) } : {}),
    };
    const row = this.deps.store.upsertAgent(agent);
    this.deps.bus.publish("agent.started", { agent: row }, row.threadId);
    return [row];
  }

  private toolResult(s: Extract<AgentSignal, { kind: "tool_result" }>): Agent[] {
    const row = this.deps.store.getAgent(s.toolUseId);
    if (!row) return [];
    const patch: Parameters<Store["updateAgent"]>[1] = {};
    if (row.kind === "subagent") {
      if (s.agentId && row.agentId !== s.agentId) patch.agentId = s.agentId;
      if (s.outputFile) patch.outputPath = s.outputFile;
      if (s.agentId && s.transcriptPath) {
        // D19: <dir of the main transcript>/<sessionId>/subagents/agent-<agentId>.jsonl (real path, D2).
        patch.transcriptPath = join(dirname(s.transcriptPath), row.sessionId, "subagents", `agent-${s.agentId}.jsonl`);
      }
      if (s.status === "completed") {
        // Foreground agent: no notification follows (D20).
        if (isOpen(row)) {
          patch.status = "done";
          patch.endedAt = s.at;
        }
      } else if (row.status === "starting" && (s.status === "async_launched" || s.status === "forked")) {
        // Launched in the background (Q16: `forked` is treated the same until understood).
        patch.status = "running";
      }
    } else {
      if (s.backgroundTaskId) {
        patch.backgroundTaskId = s.backgroundTaskId;
        if (row.status === "starting") patch.status = "running";
      } else if (isOpen(row)) {
        // The call ran in the foreground after all (background tasks disabled): it is finished.
        patch.status = "done";
        patch.endedAt = s.at;
      }
      if (s.backgroundOutputPath) patch.outputPath = s.backgroundOutputPath;
    }
    const changed = this.update(row, patch);
    if (s.agentId) {
      const start = this.pendingStarts.get(s.agentId);
      this.pendingStarts.delete(s.agentId);
      // A buffered SubagentStart applies now that the row carries the agentId (unless it already ended).
      if (start && patch.status !== "done") {
        const started = this.subagentStart(start);
        if (started.length > 0) return started;
      }
    }
    return changed;
  }

  private subagentStart(s: Extract<AgentSignal, { kind: "subagent_start" }>): Agent[] {
    let row = this.byAgentId(s.sessionId, s.agentId);
    if (!row) {
      // Foreground agents: SubagentStart precedes the PostToolUse that carries agentId. Attach to the one
      // open subagent row of the session still without an agentId whose type matches, if unambiguous.
      const candidates = this.deps.store
        .listAgents({ sessionId: s.sessionId, kind: "subagent", status: ["starting"] })
        .filter((a) => a.agentId === undefined && (a.agentType === undefined || a.agentType === s.agentType));
      if (candidates.length === 1) row = candidates[0];
    }
    if (!row) {
      this.bufferStart(s);
      return [];
    }
    return this.update(row, {
      status: "running",
      agentId: s.agentId,
      turnEndedAt: null,
      ...(isOpen(row) ? {} : { endedAt: null }),
      ...(s.agentType ? { agentType: s.agentType } : {}),
    });
  }

  private subagentStop(s: Extract<AgentSignal, { kind: "subagent_stop" }>): Agent[] {
    const row = this.byAgentId(s.sessionId, s.agentId);
    if (!row) return [];
    // Q3: "the agent's turn ended" only; not a close signal, except for a workflow's agent (nothing else follows).
    const ended = isOpen(row) && isWorkflowAgentPath(s.transcriptPath ?? row.transcriptPath);
    return this.update(row, {
      turnEndedAt: s.at,
      ...(ended ? { status: "done", endedAt: s.at } : {}),
      ...(s.transcriptPath ? { transcriptPath: s.transcriptPath } : {}),
    });
  }

  private reconcile(s: Extract<AgentSignal, { kind: "background_tasks" }>): Agent[] {
    const listed = new Map(s.tasks.map((t) => [t.id, t]));
    const workflowRuns = s.tasks.some((t) => t.type === "workflow" && !NOTIFICATION_STATUS[t.status ?? ""]);
    const out: Agent[] = [];
    for (const row of this.deps.store.listAgents({ sessionId: s.sessionId, status: OPEN })) {
      const key = row.kind === "subagent" ? row.agentId : row.backgroundTaskId;
      // Rows without an id yet (PreToolUse seen, PostToolUse not yet) cannot be matched: a concurrent
      // subagent's Stop must not close them.
      if (!key) continue;
      const task = listed.get(key);
      if (task) {
        const terminal = task.status ? NOTIFICATION_STATUS[task.status] : undefined;
        if (terminal) out.push(...this.update(row, { status: terminal, endedAt: s.at }));
        continue;
      }
      // A workflow is listed as one task; its agents are not.
      if (workflowRuns && isWorkflowAgentPath(row.transcriptPath)) continue;
      // D20: open row missing from the live snapshot → finished (missed notification).
      out.push(...this.update(row, { status: "done", endedAt: s.at }));
    }
    return out;
  }

  private notification(s: Extract<AgentSignal, { kind: "task_notification" }>): Agent[] {
    const n = s.notification;
    const status = NOTIFICATION_STATUS[n.status];
    let row = n.toolUseId ? this.deps.store.getAgent(n.toolUseId) : undefined;
    row ??= this.deps.store.listAgents({ sessionId: s.sessionId, backgroundTaskId: n.taskId })[0];
    row ??= this.byAgentId(s.sessionId, n.taskId);
    if (!row) return [];
    const patch: Parameters<Store["updateAgent"]>[1] = {};
    if (n.summary) patch.summary = singleLine(n.summary).slice(0, 1000);
    if (n.outputFile && !row.outputPath) patch.outputPath = n.outputFile;
    const code = n.summary?.match(/exit code (-?\d+)/)?.[1];
    if (row.kind === "shell" && code !== undefined) patch.exitCode = Number(code);
    if (status && (row.status !== status || isOpen(row))) {
      patch.status = status;
      patch.endedAt = s.at;
    }
    return this.update(row, patch);
  }

  private meta(s: Extract<AgentSignal, { kind: "agent_meta" }>): Agent[] {
    const byTool = s.meta.toolUseId ? this.deps.store.getAgent(s.meta.toolUseId) : undefined;
    const row = byTool ?? this.byAgentId(s.sessionId, s.agentId) ?? this.deps.store.getAgent(`agent:${s.agentId}`);
    if (row) {
      return this.update(row, {
        ...(row.agentId ? {} : { agentId: s.agentId }),
        transcriptPath: s.transcriptPath,
        ...(s.meta.agentType && !row.agentType ? { agentType: s.meta.agentType } : {}),
      });
    }
    // Q16: agents without a tool_use_id are keyed `agent:<agentId>`. meta.json alone never closes a row.
    const session = this.deps.store.getSession(s.sessionId);
    if (!session) return [];
    const agent: Agent = {
      id: s.meta.toolUseId ?? `agent:${s.agentId}`,
      threadId: session.threadId,
      sessionId: s.sessionId,
      kind: "subagent",
      label: label(s.meta.description ?? s.meta.agentType, "subagent"),
      status: "running",
      startedAt: s.at,
      agentId: s.agentId,
      transcriptPath: s.transcriptPath,
      ...(s.meta.agentType ? { agentType: s.meta.agentType } : {}),
      ...(s.parentAgentId ? { parentAgentId: s.parentAgentId } : {}),
    };
    const inserted = this.deps.store.upsertAgent(agent);
    this.deps.bus.publish("agent.started", { agent: inserted }, inserted.threadId);
    return [inserted];
  }

  private trailer(s: Extract<AgentSignal, { kind: "shell_trailer" }>): Agent[] {
    const row = this.deps.store.listAgents({ sessionId: s.sessionId, backgroundTaskId: s.backgroundTaskId })[0];
    if (!row || !isOpen(row)) return [];
    if (s.killed) return this.update(row, { status: "interrupted", endedAt: s.at });
    if (s.exitCode === undefined) return [];
    return this.update(row, { status: s.exitCode === 0 ? "done" : "failed", exitCode: s.exitCode, endedAt: s.at });
  }

  // -- helpers ----------------------------------------------------------------------------------

  private byAgentId(sessionId: string, agentId: string): Agent | undefined {
    return this.deps.store.listAgents({ sessionId, agentId }).at(-1);
  }

  private bufferStart(s: Extract<AgentSignal, { kind: "subagent_start" }>): void {
    const ttl = this.deps.bufferMs ?? 60_000;
    const now = this.deps.clock.now();
    for (const [k, v] of this.pendingStarts) if (now - v.at > ttl) this.pendingStarts.delete(k);
    this.pendingStarts.set(s.agentId, s);
  }

  private update(row: Agent, patch: Parameters<Store["updateAgent"]>[1]): Agent[] {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    const changes = keys.filter((k) => {
      const next = patch[k];
      const cur = (row as Record<string, unknown>)[k];
      return next === null ? cur !== undefined : next !== cur;
    });
    if (changes.length === 0) return [];
    const updated = this.deps.store.updateAgent(row.id, patch);
    const ended = isOpen(row) && !isOpen(updated);
    this.deps.bus.publish(ended ? "agent.ended" : "agent.updated", { agent: updated }, updated.threadId);
    return [updated];
  }
}

export function createHookAgentTracker(deps: HookAgentTrackerDeps): HookAgentTracker {
  return new HookAgentTracker(deps);
}
