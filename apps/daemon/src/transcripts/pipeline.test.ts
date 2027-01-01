import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Thread, TranscriptMessage } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import type { BusEvent, UnmanagedSessionInfo } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeSession, makeThread, T0 } from "../store/fixtures";
import { type CreateTranscriptsOptions, createTranscripts, type Transcripts } from "./create";
import { createStoreForkSink } from "./fork-sink";
import { COPIED_TAIL, doingText, type SessionTitleSink } from "./pipeline";
import {
  AGENTS,
  ASLUG,
  BASIC,
  BG,
  F1,
  F2,
  fixturePath,
  freshCopy,
  LSLUG,
  PARENT,
  projectsRoot,
  SLUG,
  SUB,
  SUBSLUG,
  WSLUG,
} from "./test-helpers";

let clock: ManualClock;
let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let adopted: UnmanagedSessionInfo[];
let t: Transcripts;
let root: string;

const BIRTH: Record<string, number> = { [PARENT]: 1, [F1]: 2, [F2]: 3, [BG]: 4 };

async function boot(copy: string[], extra: Partial<CreateTranscriptsOptions> = {}) {
  root = projectsRoot(copy);
  t = createTranscripts({
    store,
    bus,
    clock,
    projectsDir: root,
    forkSink: createStoreForkSink({ store, bus, ids: createIdProvider(), clock }),
    unmanaged: {
      adopt(info) {
        adopted.push(info);
        return undefined;
      },
    },
    tailer: { watch: false, pollIntervalMs: 0, debounceMs: 0, newSessionGraceMs: 0 },
    sweepIntervalMs: 0,
    lineageDebounceMs: 0,
    birthtime: (p) => BIRTH[p.split("/").pop()?.replace(".jsonl", "") ?? ""],
    ...extra,
  });
  await t.start();
}

/** Write fixture files after start (they are new files) and let the pipeline settle. */
async function arrive(...rel: string[][]) {
  for (const parts of rel) {
    const dst = join(root, ...parts);
    mkdirSync(join(dst, ".."), { recursive: true });
    freshCopy(fixturePath(...parts), dst);
  }
  await settle();
}

async function settle() {
  t.tailer.scan();
  await t.tailer.flush();
  await t.pipeline.idle();
}

function claim(threadId: string, sessionId: string, over: Partial<Thread> = {}, startedAt = T0) {
  if (!store.getThread(threadId)) store.insertThread(makeThread({ id: threadId, ...over }));
  store.upsertSession(makeSession({ id: sessionId, threadId, transcriptPath: "", startedAt }));
  store.updateThread(threadId, { activeSessionId: sessionId });
}

beforeEach(() => {
  clock = new ManualClock(T0);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  adopted = [];
  bus.subscribe((e) => events.push(e));
  store.insertProject(makeProject());
});

afterEach(async () => {
  await t?.stop();
});

describe("what an agent is doing", () => {
  const use = (name: string, input: Record<string, unknown>) =>
    ({ kind: "tool_use", uuid: "u", ts: T0, toolUseId: "t", name, input }) as TranscriptMessage;
  test("its last step, in a few words", () => {
    expect(doingText([use("Edit", { file_path: "/x/src/ThreadChat.swift" })])).toBe("Edit ThreadChat.swift");
    expect(doingText([use("Bash", { command: "bun test", description: "Run the tests" })])).toBe("Run the tests");
    expect(doingText([use("Grep", { pattern: "held" })])).toBe("Grep held");
    expect(
      doingText([
        use("Read", { file_path: "a" }),
        { kind: "assistant_text", uuid: "u", ts: T0, text: "Now\nthe rest" } as TranscriptMessage,
      ]),
    ).toBe("Now the rest");
    expect(doingText([use("Bash", { command: "x".repeat(500) })])?.length).toBe(100);
    expect(doingText([])).toBeUndefined();
  });
});

describe("batches → events and agents (D24: hooks missed)", () => {
  test("transcript.appended and agent rows from the transcript alone", async () => {
    await boot([]);
    claim("thr_a", SUB);
    await arrive([SUBSLUG, `${SUB}.jsonl`]);
    const appended = events.filter((e) => e.type === "transcript.appended");
    expect(appended.length).toBe(1);
    expect(appended[0]).toMatchObject({ threadId: "thr_a", payload: { threadId: "thr_a", sessionId: SUB } });
    expect(store.getAgent("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")).toMatchObject({
      status: "done",
      agentId: "af89cd99071b6f6ab",
      summary: 'Agent "pong check" finished',
    });
    expect(store.getAgent("toolu_01G5wAC5E1D4uUz3ssy4FvuC")).toMatchObject({
      kind: "shell",
      status: "done",
      backgroundTaskId: "bvyysqwcd",
      exitCode: 0,
    });
    // subagent transcript: events carry agentId; meta corroborates only
    await arrive(
      [SUBSLUG, SUB, "subagents", "agent-af89cd99071b6f6ab.jsonl"],
      [SUBSLUG, SUB, "subagents", "agent-af89cd99071b6f6ab.meta.json"],
    );
    const sub = events.filter((e) => e.type === "transcript.appended").at(-1);
    expect(sub).toMatchObject({ payload: { agentId: "af89cd99071b6f6ab" } });
    expect(store.getAgent("toolu_011EdeJ3EVh9KV1xwzFpW2Vt")?.transcriptPath).toEndWith("agent-af89cd99071b6f6ab.jsonl");
  });

  test("the first message makes the thread resumable and forkable (thread.updated)", async () => {
    await boot([]);
    claim("thr_a", SUB);
    expect(store.getThread("thr_a")).toMatchObject({ resumable: false, canFork: false });
    await arrive([SUBSLUG, `${SUB}.jsonl`]);
    expect(store.getThread("thr_a")).toMatchObject({ resumable: true, canFork: true });
    expect(store.getSession(SUB)?.hasMessages).toBe(true);
    const updated = events.filter((e) => e.type === "thread.updated");
    expect(updated.at(-1)).toMatchObject({ payload: { thread: { id: "thr_a", resumable: true } } });
  });

  test("history copied into a fork (older than the session start) is not replayed as agent signals", async () => {
    await boot([]);
    claim("thr_a", AGENTS, {}, Date.parse("2027-01-01T00:00:00Z"));
    await arrive([ASLUG, `${AGENTS}.jsonl`]);
    expect(events.some((e) => e.type === "transcript.appended")).toBe(true);
    expect(store.listAgents()).toEqual([]);
  });

  test("history copied into a fork is left out of the stream but for its end: one empty omitted event says to fetch it", async () => {
    await boot([]);
    const sid = "e0000000-0000-4000-8000-000000000003";
    const start = Date.parse("2027-01-01T00:00:00Z");
    claim("thr_a", sid, {}, start);
    const line = (uuid: string, ts: number) =>
      `${JSON.stringify({ type: "user", uuid, sessionId: sid, timestamp: new Date(ts).toISOString(), message: { content: `${uuid} ${"x".repeat(200)}` } })}\n`;
    const copied = Array.from({ length: 2000 }, (_, i) => line(`c${i}`, start - 86_400_000 + i));
    mkdirSync(join(root, SLUG), { recursive: true });
    writeFileSync(
      join(root, SLUG, `${sid}.jsonl`),
      copied.join("") + line("n0", start + 1000) + line("n1", start + 2000),
    );
    await settle();
    const appended = events.flatMap((e) => (e.type === "transcript.appended" ? [e.payload] : []));
    expect(appended.flatMap((p) => p.messages.map((m) => m.uuid))).toEqual([
      ...Array.from({ length: COPIED_TAIL }, (_, i) => `c${2000 - COPIED_TAIL + i}`),
      "n0",
      "n1",
    ]);
    expect(appended.filter((p) => p.omitted)).toEqual([
      { threadId: "thr_a", sessionId: sid, messages: [], omitted: true },
    ]);
    expect(appended.at(-1)?.omitted).toBe(true);
    expect(store.getThread("thr_a")).toMatchObject({ resumable: true });
    // Lines written later are live, and say nothing more.
    appendFileSync(join(root, SLUG, `${sid}.jsonl`), line("n2", start + 3000));
    await settle();
    const later = events.flatMap((e) => (e.type === "transcript.appended" ? [e.payload] : [])).slice(appended.length);
    expect(later).toEqual([expect.objectContaining({ messages: [expect.objectContaining({ uuid: "n2" })] })]);
    expect(later[0]?.omitted).toBeUndefined();
  });

  test("an unclaimed session's batches publish nothing", async () => {
    await boot([]);
    await arrive([SLUG, `${BASIC}.jsonl`]);
    expect(events).toEqual([]);
    expect(adopted.map((a) => [a.sessionId, a.title, a.cwd])).toEqual([
      [BASIC, "My basic thread", "/Users/USER/src/demo"],
    ]);
  });
});

describe("auto-detected forks (D5/D6, D10, Q2)", () => {
  test("TUI /fork background session of a managed thread → unmanaged fork thread", async () => {
    await boot([`${LSLUG}/${PARENT}.jsonl`]);
    claim("thr_p", PARENT);
    await arrive([LSLUG, `${BG}.jsonl`]);
    const forks = store.listThreads({ parentThreadId: "thr_p" });
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({
      kind: "fork",
      unmanaged: true,
      title: "Background research",
      forkPointMessageUuid: "p-s2",
      forkPointMessageIndex: 4,
      activeSessionId: BG,
      worktreePath: "/Users/USER/src/demo",
    });
    expect(store.getSession(BG)).toMatchObject({
      parentSessionId: PARENT,
      parentVia: "background",
      forkPointMessageUuid: "p-s2",
    });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["thread.created", "session.started"]));
    expect(adopted).toEqual([]);
  });

  test("--fork-session from another worktree's project dir → via fork", async () => {
    await boot([`${LSLUG}/${PARENT}.jsonl`]);
    claim("thr_p", PARENT);
    await arrive([WSLUG, `${F1}.jsonl`]);
    const [fork] = store.listThreads({ parentThreadId: "thr_p" });
    expect(fork).toMatchObject({ kind: "fork", title: "title thr_p (fork)" });
    expect(store.getSession(F1)?.parentVia).toBe("fork");
  });

  test("app fork (D4): the fork point is filled once the file exists", async () => {
    await boot([`${LSLUG}/${PARENT}.jsonl`]);
    claim("thr_p", PARENT);
    claim("thr_f", F2, { kind: "fork", parentThreadId: "thr_p" });
    await arrive([LSLUG, `${F2}.jsonl`]);
    expect(store.getSession(F2)).toMatchObject({
      parentSessionId: PARENT,
      parentVia: "fork",
      forkPointMessageUuid: "p-s2",
      transcriptPath: join(root, LSLUG, `${F2}.jsonl`),
    });
    expect(store.getThread("thr_f")).toMatchObject({ forkPointMessageUuid: "p-s2", forkPointMessageIndex: 4 });
    expect(events.some((e) => e.type === "session.updated")).toBe(true);
    expect(events.some((e) => e.type === "thread.updated" && e.threadId === "thr_f")).toBe(true);
  });
});

describe("the search for a parent (D5.2)", () => {
  const line = (uuid: string, at: number, content = "x") =>
    `${JSON.stringify({ type: "user", uuid, timestamp: new Date(at).toISOString(), message: { content } })}\n`;
  const [parent, child] = ["e1000000-0000-4000-8000-000000000001", "e1000000-0000-4000-8000-000000000002"];

  async function forked(parentWrittenAt: number): Promise<void> {
    await boot([], { birthtime: (p) => (p.includes(parent) ? 1 : 2) });
    claim("thr_a", child);
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${parent}.jsonl`);
    writeFileSync(file, line("first", T0) + line("own", T0 + 1000));
    utimesSync(file, parentWrittenAt / 1000, parentWrittenAt / 1000);
    writeFileSync(join(dir, `${child}.jsonl`), line("first", T0) + line("new", T0 + 2000));
    await settle();
  }

  test("a transcript that holds the copied line is found by it", async () => {
    await forked(T0 + 1000);
    expect(store.getSession(child)).toMatchObject({ parentSessionId: parent, forkPointMessageUuid: "first" });
  });

  test("a clock that was set back a little does not hide it", async () => {
    await forked(T0 - 60_000);
    expect(store.getSession(child)?.parentSessionId).toBe(parent);
  });

  test("a transcript last written long before the line cannot hold it and is not searched", async () => {
    await forked(T0 - 24 * 3600_000);
    expect(store.getSession(child)?.parentSessionId).toBeUndefined();
  });
});

describe("D21 interrupted", () => {
  beforeEach(async () => {
    await boot([ASLUG]);
    claim("thr_a", AGENTS);
    const at = Date.parse("2026-12-13T10:00:00Z");
    for (const [id, input] of [
      ["toolu_d_agent", { description: "fork it" }],
      ["toolu_d_fg", { description: "foreground check" }],
    ] as const) {
      t.agents.apply({
        kind: "tool_use",
        threadId: "thr_a",
        sessionId: AGENTS,
        toolUseId: id,
        toolName: "Agent",
        input,
        at,
      });
    }
    t.agents.apply({
      kind: "tool_use",
      threadId: "thr_a",
      sessionId: AGENTS,
      toolUseId: "toolu_d_shell",
      toolName: "Bash",
      input: { command: "sleep 600", run_in_background: true },
      at,
    });
    t.agents.apply({
      kind: "tool_result",
      sessionId: AGENTS,
      toolUseId: "toolu_d_shell",
      backgroundTaskId: "bkilled01",
      at,
    });
    t.agents.apply({
      kind: "agent_meta",
      sessionId: AGENTS,
      agentId: "a0000000000000w01",
      meta: { description: "phase 1" },
      transcriptPath: "/x",
      at,
    });
  });

  test("interruptSession re-reads the jsonl and meta.json first, then interrupts the rest", async () => {
    const interrupted = await t.pipeline.interruptSession(AGENTS, T0 + 99);
    expect(store.getAgent("toolu_d_shell")).toMatchObject({
      status: "interrupted",
      summary: expect.stringContaining("killed"),
    });
    expect(store.getAgent("toolu_d_fg")?.status).toBe("done"); // toolUseResult completed
    expect(store.getAgent("agent:a0000000000000w01")?.status).toBe("done"); // meta finished (Q16)
    expect(interrupted.map((a) => a.id)).toEqual(["toolu_d_agent"]); // forked, no terminal record
    expect(store.getAgent("toolu_d_agent")).toMatchObject({ status: "interrupted", endedAt: T0 + 99 });
  });

  test("sweep interrupts rows whose thread exited; recoverAgents counts", async () => {
    expect(await t.pipeline.sweep(T0 + 1)).toEqual([]);
    store.updateThread("thr_a", { status: "exited" });
    const swept = await t.pipeline.sweep(T0 + 2);
    expect(swept.length).toBe(1);
    expect(await t.pipeline.recoverAgents(T0 + 3)).toBe(0);
  });
});

describe("a workflow's agents whose SubagentStop was missed (the daemon was down)", () => {
  test("sweep closes those with a result in the run's journal, not a restarted or half-written one", async () => {
    await boot([]);
    const sid = "e0000000-0000-4000-8000-00000000000f";
    claim("thr_a", sid);
    const run = join(root, SLUG, sid, "subagents", "workflows", "wf_1");
    mkdirSync(run, { recursive: true });
    const ids = ["a0000000000000w11", "a0000000000000w12", "a0000000000000w13", "a0000000000000w14"] as const;
    for (const id of ids) {
      t.agents.apply({
        kind: "agent_meta",
        sessionId: sid,
        agentId: id,
        meta: { description: id, agentType: "workflow-subagent" },
        transcriptPath: join(run, `agent-${id}.jsonl`),
        at: T0,
      });
    }
    const entry = (type: string, agentId: string) => `${JSON.stringify({ type, agentId, result: "x" })}\n`;
    writeFileSync(
      join(run, "journal.jsonl"),
      `${JSON.stringify({ type: "launched" })}\n${ids.map((id) => entry("started", id)).join("")}` +
        `${entry("result", ids[0])}${entry("result", ids[1])}${entry("started", ids[1])}` +
        entry("result", ids[2]).slice(0, 30),
    );
    expect((await t.pipeline.sweep(T0 + 9)).map((a) => a.agentId)).toEqual([ids[0]]);
    expect(store.getAgent(`agent:${ids[0]}`)).toMatchObject({ status: "done", endedAt: T0 + 9 });
    for (const id of ids.slice(1)) expect(store.getAgent(`agent:${id}`)?.status).toBe("running");
  });
});

describe("session names (custom-title / ai-title)", () => {
  test("a thread's main transcript: the batch's latest names reach the sink; a /rename in the batch is explicit", async () => {
    const seen: Parameters<SessionTitleSink["sessionTitled"]>[0][] = [];
    await boot([], { titles: { sessionTitled: (x) => seen.push(x) } });
    const sid = "e0000000-0000-4000-8000-000000000001";
    claim("thr_a", sid);
    const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
    const ts = new Date(T0).toISOString();
    mkdirSync(join(root, SLUG), { recursive: true });
    const file = join(root, SLUG, `${sid}.jsonl`);
    writeFileSync(
      file,
      line({ type: "user", uuid: "u1", sessionId: sid, timestamp: ts, message: { role: "user", content: "hi" } }) +
        line({
          type: "system",
          subtype: "local_command",
          uuid: "u2",
          sessionId: sid,
          timestamp: ts,
          content: "<command-name>/rename</command-name>\n<command-args>Fix cart</command-args>",
        }) +
        line({ type: "ai-title", aiTitle: "Cart bug", sessionId: sid }) +
        line({ type: "custom-title", customTitle: "Fix cart", sessionId: sid }) +
        line({ type: "agent-name", agentName: "Fix cart", sessionId: sid }),
    );
    await settle();
    const base = { threadId: "thr_a", sessionId: sid, explicit: true, newFile: true };
    expect(seen).toEqual([
      { ...base, source: "ai-title", title: "Cart bug" },
      { ...base, source: "custom-title", title: "Fix cart" },
    ]);
    // Claude re-appending the name every turn: not explicit.
    appendFileSync(file, line({ type: "custom-title", customTitle: "Fix cart", sessionId: sid }));
    await settle();
    expect(seen.at(-1)).toEqual({ ...base, source: "custom-title", title: "Fix cart", explicit: false });
    expect(seen).toHaveLength(3);
  });

  test("a large read that arrives in parts gives one set of names", async () => {
    const seen: Parameters<SessionTitleSink["sessionTitled"]>[0][] = [];
    await boot([], { titles: { sessionTitled: (x) => seen.push(x) } });
    const sid = "e0000000-0000-4000-8000-000000000002";
    claim("thr_a", sid);
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ ...o, sessionId: sid })}\n`;
    const filler = Array.from({ length: 100 }, (_, i) =>
      line({ type: "user", uuid: `f${i}`, message: { content: "x".repeat(10_000) } }),
    ).join("");
    mkdirSync(join(root, SLUG), { recursive: true });
    writeFileSync(
      join(root, SLUG, `${sid}.jsonl`),
      line({ type: "ai-title", aiTitle: "First" }) +
        line({ type: "system", subtype: "local_command", uuid: "c", content: "<command-name>/rename</command-name>" }) +
        line({ type: "custom-title", customTitle: "Old name" }) +
        filler +
        line({ type: "ai-title", aiTitle: "Second" }) +
        filler.replaceAll('"uuid":"f', '"uuid":"g') +
        line({ type: "custom-title", customTitle: "New name" }) +
        filler.replaceAll('"uuid":"f', '"uuid":"h'),
    );
    await settle();
    const base = { threadId: "thr_a", sessionId: sid, explicit: true, newFile: true };
    expect(seen).toEqual([
      { ...base, source: "ai-title", title: "Second" },
      { ...base, source: "custom-title", title: "New name" },
    ]);
  });
});
