import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, HookEventName } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import type { AgentSignal, BusEvent } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeSession, makeThread, T0 } from "../store/fixtures";
import { POC_FIXTURES } from "../transcripts/test-helpers";
import { agentSignalsFromHook } from "./hook-signals";
import { DefaultAgentTracker } from "./tracker";

let clock: ManualClock;
let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let tracker: DefaultAgentTracker;
let logs: string[];

beforeEach(() => {
  clock = new ManualClock(T0);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  bus.subscribe((e) => events.push(e));
  logs = [];
  tracker = new DefaultAgentTracker({ store, bus, clock, log: (m) => logs.push(m) });
  store.insertProject(makeProject());
  store.insertThread(makeThread({ id: "thr_a" }));
});

function session(id: string) {
  if (!store.getSession(id)) store.upsertSession(makeSession({ id, threadId: "thr_a" }));
}

interface HookRecord {
  ts_ms: number;
  argv_event: HookEventName;
  payload: Record<string, unknown>;
}

function hooks(file: string): HookRecord[] {
  return readFileSync(join(POC_FIXTURES, "subagents", file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as HookRecord);
}

function replay(records: HookRecord[], until?: (r: HookRecord) => boolean): void {
  for (const r of records) {
    if (until?.(r)) return;
    clock.set(r.ts_ms);
    for (const s of agentSignalsFromHook(r.argv_event, r.payload, { threadId: "thr_a", at: r.ts_ms })) tracker.apply(s);
  }
}

const statusOf = (id: string) => store.getAgent(id)?.status;

describe("hook replays (fixtures/poc/subagents)", () => {
  test("print mode: async agent + background shell; Stop background_tasks[] reconciliation closes them (D20)", () => {
    const recs = hooks("hooks-print-mode.jsonl");
    session(recs[0]?.payload.session_id as string);
    // up to the first Stop: both open
    const firstStop = recs.findIndex((r) => r.argv_event === "Stop");
    replay(recs.slice(0, firstStop + 1));
    expect(store.getAgent("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")).toMatchObject({
      kind: "subagent",
      label: "pong check",
      status: "running",
      agentId: "af89cd99071b6f6ab",
      agentType: "general-purpose",
      outputPath: expect.stringContaining("af89cd99071b6f6ab.output"),
      transcriptPath: expect.stringMatching(
        /875ea88d-a73a-4351-8f62-3773eebdff74\/subagents\/agent-af89cd99071b6f6ab\.jsonl$/,
      ),
    });
    expect(store.getAgent("toolu_01G5wAC5E1D4uUz3ssy4FvuC")).toMatchObject({
      kind: "shell",
      label: "sleep 6; echo BGDONE",
      status: "running",
      backgroundTaskId: "bvyysqwcd",
    });
    // SubagentStop is not a close signal (Q3): it only marks the turn end.
    const stop = recs.findIndex((r) => r.argv_event === "SubagentStop");
    replay(recs.slice(firstStop + 1, stop + 1));
    expect(statusOf("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")).toBe("running");
    expect(store.getAgent("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")?.turnEndedAt).toBe(recs[stop]?.ts_ms as number);
    // the next Stop lists no background tasks → both done
    replay(recs.slice(stop + 1));
    expect(statusOf("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")).toBe("done");
    expect(statusOf("toolu_01G5wAC5E1D4uUz3ssy4FvuC")).toBe("done");
    // the nested Bash inside the agent (no run_in_background) never became a row
    expect(store.getAgent("toolu_01NBXfgCT7TFDoPYVSpwEEJB")).toBeUndefined();
    expect(events.filter((e) => e.type === "agent.ended")).toHaveLength(2);
    expect(tracker.bufferedCount).toBe(0);
  });

  test("foreground mode: PostToolUse completed closes; the buffered SubagentStart does not reopen", () => {
    const recs = hooks("hooks-foreground-mode.jsonl");
    session(recs[0]?.payload.session_id as string);
    replay(recs);
    expect(store.getAgent("toolu_017bk4FTVadVtzoTJoD3EFej")).toMatchObject({
      status: "done",
      agentId: "a887638d3e6a096e8",
    });
    expect(store.listAgents()).toHaveLength(1);
  });

  test("TUI mode: PostToolUse before SubagentStart; at SessionEnd the open shells are interrupted (D21)", () => {
    const recs = hooks("hooks-tui-mode.jsonl");
    session(recs[0]?.payload.session_id as string);
    replay(recs);
    const open = store.listAgents({ status: ["starting", "running"] });
    expect(open.map((a) => a.backgroundTaskId).sort()).toEqual(["b7r7gfusd", "bixglsn35"]);
    // the shell started by an agent records it as parent
    expect(store.listAgents({ backgroundTaskId: "bixglsn35" })[0]?.parentAgentId).toBe("a9b984f68af18e15e");
    const end = recs.at(-1) as HookRecord;
    const changed = tracker.interruptOpen({ sessionId: end.payload.session_id as string }, end.ts_ms);
    expect(changed.map((a) => a.status)).toEqual(["interrupted", "interrupted"]);
    expect(store.listAgents({ status: ["starting", "running"] })).toEqual([]);
  });
});

describe("rules", () => {
  const tu = (over: Partial<Extract<AgentSignal, { kind: "tool_use" }>> = {}): AgentSignal => ({
    kind: "tool_use",
    threadId: "thr_a",
    sessionId: "ses_a",
    toolUseId: "toolu_1",
    toolName: "Agent",
    input: { description: "explore", subagent_type: "Explore" },
    at: T0,
    ...over,
  });

  beforeEach(() => session("ses_a"));

  test("only Agent/Task and background Bash create rows", () => {
    expect(tracker.apply(tu({ toolName: "Read", input: {} }))).toEqual([]);
    expect(tracker.apply(tu({ toolName: "Bash", input: { command: "ls" } }))).toEqual([]);
    expect(tracker.apply(tu({ toolName: "Task" }))[0]).toMatchObject({ status: "starting", agentType: "Explore" });
    expect(
      tracker.apply(
        tu({ toolUseId: "toolu_2", toolName: "Bash", input: { command: "sleep 9", run_in_background: true } }),
      )[0],
    ).toMatchObject({ kind: "shell", label: "sleep 9" });
  });

  test("idempotent: the same tool_use from hook and transcript publishes once", () => {
    tracker.apply(tu());
    const n = events.length;
    expect(tracker.apply(tu({ at: T0 + 5 }))).toEqual([]);
    expect(events.length).toBe(n);
  });

  test("notification before its row is buffered and applied when the id appears", () => {
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "a1", toolUseId: "toolu_1", status: "failed", summary: "boom" },
      at: T0 + 10,
    });
    expect(tracker.bufferedCount).toBe(2);
    tracker.apply(tu());
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "failed", summary: "boom", endedAt: T0 + 10 });
  });

  test("SubagentStart reopens a finished agent (resumed agent, D20); later notification closes again", () => {
    tracker.apply(tu());
    tracker.apply({
      kind: "tool_result",
      sessionId: "ses_a",
      toolUseId: "toolu_1",
      status: "async_launched",
      agentId: "a1",
      at: T0 + 1,
    });
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "a1", status: "completed" },
      at: T0 + 2,
    });
    expect(statusOf("toolu_1")).toBe("done");
    tracker.apply({ kind: "subagent_start", sessionId: "ses_a", agentId: "a1", at: T0 + 3 });
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "running" });
    expect(store.getAgent("toolu_1")?.endedAt).toBeUndefined();
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "a1", status: "completed", usage: { durationMs: 99 } },
      at: T0 + 4,
    });
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "done", endedAt: T0 + 4 });
  });

  test("killed → interrupted; stopped → stopped; reconciliation guess corrected by the notification", () => {
    tracker.apply(tu({ toolUseId: "toolu_s", toolName: "Bash", input: { command: "x", run_in_background: true } }));
    tracker.apply({
      kind: "tool_result",
      sessionId: "ses_a",
      toolUseId: "toolu_s",
      backgroundTaskId: "b1",
      at: T0 + 1,
    });
    tracker.apply({ kind: "background_tasks", sessionId: "ses_a", tasks: [], at: T0 + 2 });
    expect(statusOf("toolu_s")).toBe("done");
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "b1", status: "killed", summary: 'Background command "x" was killed' },
      at: T0 + 3,
    });
    expect(statusOf("toolu_s")).toBe("interrupted");
    tracker.apply(tu({ toolUseId: "toolu_t" }));
    tracker.apply({
      kind: "tool_result",
      sessionId: "ses_a",
      toolUseId: "toolu_t",
      agentId: "a2",
      status: "async_launched",
      at: T0 + 4,
    });
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "a2", status: "stopped" },
      at: T0 + 5,
    });
    expect(statusOf("toolu_t")).toBe("stopped");
  });

  test("shell exit code from the notification summary and from the .output trailer", () => {
    for (const [id, bg] of [
      ["toolu_x", "bx"],
      ["toolu_y", "by"],
    ] as const) {
      tracker.apply(tu({ toolUseId: id, toolName: "Bash", input: { command: id, run_in_background: true } }));
      tracker.apply({ kind: "tool_result", sessionId: "ses_a", toolUseId: id, backgroundTaskId: bg, at: T0 + 1 });
    }
    tracker.apply({
      kind: "task_notification",
      sessionId: "ses_a",
      notification: { taskId: "bx", status: "completed", summary: 'Background command "x" completed (exit code 0)' },
      at: T0 + 2,
    });
    expect(store.getAgent("toolu_x")).toMatchObject({ status: "done", exitCode: 0 });
    tracker.apply({
      kind: "shell_trailer",
      sessionId: "ses_a",
      backgroundTaskId: "by",
      exitCode: 3,
      killed: false,
      at: T0 + 3,
    });
    expect(store.getAgent("toolu_y")).toMatchObject({ status: "failed", exitCode: 3 });
  });

  test("status forked is treated as async (Q16) and logged once", () => {
    tracker.apply(tu());
    tracker.apply({
      kind: "tool_result",
      sessionId: "ses_a",
      toolUseId: "toolu_1",
      status: "forked",
      agentId: "af",
      at: T0 + 1,
    });
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "running", agentId: "af" });
    expect(logs.filter((l) => l.includes("forked"))).toHaveLength(1);
  });

  test("Q16: meta.json without toolUseId creates an agent:<id> row; finished closes it", () => {
    const base = {
      kind: "agent_meta" as const,
      sessionId: "ses_a",
      agentId: "aw1",
      transcriptPath: "/p/s/subagents/workflows/wf/agent-aw1.jsonl",
      at: T0,
    };
    const [row] = tracker.apply({ ...base, meta: { description: "phase 1", agentType: "workflow-subagent" } });
    expect(row).toMatchObject({ id: "agent:aw1", status: "running", label: "phase 1", agentId: "aw1" });
    tracker.apply({ ...base, meta: { finished: true }, at: T0 + 5 });
    expect(store.getAgent("agent:aw1")).toMatchObject({ status: "done", endedAt: T0 + 5 });
  });

  test("what an agent did last is kept while it runs, and its workflow from the start", () => {
    const workflow = { id: "wf_1", name: "review", phase: "Check" };
    tracker.apply({
      kind: "agent_meta",
      sessionId: "ses_a",
      agentId: "aw9",
      meta: { description: "check:mac", workflow },
      transcriptPath: "/p/s/subagents/workflows/wf_1/agent-aw9.jsonl",
      at: T0,
    });
    const doing = (text: string) =>
      tracker.apply({ kind: "agent_doing", sessionId: "ses_a", agentId: "aw9", doing: text, at: T0 });
    expect(doing("Edit a.ts")).toHaveLength(1);
    expect(doing("Edit a.ts")).toHaveLength(0);
    expect(store.getAgent("agent:aw9")).toMatchObject({ workflow, doing: "Edit a.ts" });
    store.updateAgent("agent:aw9", { status: "done", endedAt: T0 + 1 });
    expect(doing("late")).toHaveLength(0);
  });

  describe("a workflow's agents (Claude Code 2.1.353: `background_tasks` lists the run, not its agents)", () => {
    const path = (id: string) => `/p/s/subagents/workflows/wf_1/agent-${id}.jsonl`;
    const run = { id: "w1", type: "workflow", status: "running", description: "scout" };
    const tasks = (at: number, ...list: { id: string; type: string }[]) =>
      tracker.apply({ kind: "background_tasks", sessionId: "ses_a", tasks: list, at });
    const meta = (id: string, at = T0) =>
      tracker.apply({
        kind: "agent_meta",
        sessionId: "ses_a",
        agentId: id,
        meta: { description: `scout ${id}`, agentType: "workflow-subagent" },
        transcriptPath: path(id),
        at,
      });
    const stop = (id: string, at: number) =>
      tracker.apply({ kind: "subagent_stop", sessionId: "ses_a", agentId: id, transcriptPath: path(id), at });
    const status = (id: string) => store.getAgent(`agent:${id}`)?.status;

    test("stay running when the main turn ends; each closes at its own SubagentStop", () => {
      for (const id of ["aw1", "aw2"]) meta(id);
      tasks(T0 + 5, run);
      expect([status("aw1"), status("aw2")]).toEqual(["running", "running"]);
      stop("aw1", T0 + 10);
      tasks(T0 + 10, run);
      expect(store.getAgent("agent:aw1")).toMatchObject({ status: "done", endedAt: T0 + 10 });
      expect(status("aw2")).toBe("running");
    });

    test("close when no workflow is listed any more (a stopped run, a missed SubagentStop)", () => {
      meta("aw1");
      tasks(T0 + 5, { id: "b1", type: "shell" });
      expect(status("aw1")).toBe("done");
    });

    test("a SubagentStop that came before the agent's file was seen still closes it", () => {
      stop("aw1", T0 + 3);
      meta("aw1", T0 + 50);
      expect(store.getAgent("agent:aw1")).toMatchObject({ status: "done", startedAt: T0 + 50, endedAt: T0 + 50 });
    });

    test("other agents are reconciled as before while a workflow runs", () => {
      tracker.apply(tu());
      tracker.apply({
        kind: "tool_result",
        sessionId: "ses_a",
        toolUseId: "toolu_1",
        status: "async_launched",
        agentId: "a1",
        at: T0,
      });
      tasks(T0 + 5, run);
      expect(store.getAgent("toolu_1")?.status).toBe("done");
    });
  });

  test("meta.json finished only corroborates tool_use_id rows (no close)", () => {
    tracker.apply(tu());
    tracker.apply({
      kind: "agent_meta",
      sessionId: "ses_a",
      agentId: "a1",
      meta: { toolUseId: "toolu_1", finished: true },
      transcriptPath: "/t",
      at: T0 + 1,
    });
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "starting", agentId: "a1", transcriptPath: "/t" });
  });

  test("meta for an unclaimed session creates nothing", () => {
    expect(
      tracker.apply({ kind: "agent_meta", sessionId: "nope", agentId: "a", meta: {}, transcriptPath: "/t", at: T0 }),
    ).toEqual([]);
  });

  test("events: started, updated, ended with the thread id", () => {
    tracker.apply(tu());
    tracker.apply({
      kind: "tool_result",
      sessionId: "ses_a",
      toolUseId: "toolu_1",
      status: "completed",
      agentId: "a1",
      at: T0 + 1,
    });
    expect(events.map((e) => [e.type, e.threadId])).toEqual([
      ["agent.started", "thr_a"],
      ["agent.ended", "thr_a"],
    ]);
    const ended = events[1] as BusEvent & { payload: { agent: Agent } };
    expect(ended.payload.agent).toMatchObject({ status: "done", endedAt: T0 + 1 });
  });

  test("a foreground agent stopped with Esc (a result with neither status nor id) is interrupted, not left running", () => {
    tracker.apply(tu());
    tracker.apply({
      kind: "agent_meta",
      sessionId: "ses_a",
      agentId: "a1",
      meta: { toolUseId: "toolu_1" },
      transcriptPath: "/t",
      at: T0 + 1,
    });
    tracker.apply({ kind: "tool_result", sessionId: "ses_a", toolUseId: "toolu_1", at: T0 + 2 });
    expect(store.getAgent("toolu_1")).toMatchObject({ status: "interrupted", endedAt: T0 + 2 });
  });

  test("buffered signals expire", () => {
    tracker.apply({ kind: "subagent_start", sessionId: "ses_a", agentId: "ghost", at: T0 });
    expect(tracker.bufferedCount).toBe(1);
    clock.advance(11 * 60_000);
    tracker.apply({ kind: "background_tasks", sessionId: "ses_a", tasks: [], at: clock.now() });
    expect(tracker.bufferedCount).toBe(0);
  });
});
