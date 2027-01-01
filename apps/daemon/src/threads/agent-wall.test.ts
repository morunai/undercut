/** An agent's own tools reach threads of its own agent only: over the real routes, with a real store behind them. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { AGENT_HEADER, HOOK_HEADERS, type StateSnapshot, type Thread } from "@ccx/protocol";
import { systemClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { MemoryAuditLog } from "../permissions/audit";
import { type RunningServer, startServer } from "../server";
import { FakeHandoffService, FakePermissionBroker, FakeThreadService } from "../server/fake";
import { createStore, type SqliteStore } from "../store";
import { makePermission, makeProject, makeSession, makeThread } from "../store/fixtures";
import { waitUntil } from "../tmux/testkit";
import { AgentWall } from "./agent-wall";

const TOKEN = "t".repeat(43);
const audit = new MemoryAuditLog();
const bus = new InMemoryEventBus();
const threads = new FakeThreadService(bus);
let store: SqliteStore;
let srv: RunningServer;

beforeAll(() => {
  store = createStore({ path: ":memory:", clock: systemClock });
  store.insertProject(makeProject());
  for (const id of ["claude1", "claude2"]) store.insertThread(makeThread({ id, title: `SECRET ${id}` }));
  for (const id of ["codex1", "codex2"]) {
    store.insertThread(makeThread({ id, title: `SECRET ${id}`, agent: "codex", statusNote: "SECRET note" }));
  }
  // codex1 was Claude's first.
  store.upsertSession(makeSession({ id: "old", threadId: "codex1" }));
  store.upsertSession(makeSession({ id: "new", threadId: "codex1", agent: "codex" }));
  store.upsertSession(makeSession({ id: "mine", threadId: "claude1" }));
  threads.snapshot = () => store.snapshot(1);
  srv = startServer({
    ...{ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, permissions: new FakePermissionBroker() },
    handoffs: new FakeHandoffService(threads.threads, bus),
    wall: new AgentWall({ store, audit }),
    messages: { send: async () => ({ ok: true, delivery: "queued" }), expect: () => {}, wasRead: () => {} },
    transcripts: {
      page: async (q) => ({ threadId: q.threadId, sessionId: q.sessionId ?? "", messages: [] }),
      resolvePath: async () => undefined,
    },
  });
});
afterAll(() => srv.stop());

const call = async (from: Record<string, string>, method: string, path: string, body?: object) => {
  const res = await fetch(`${srv.urls[0]}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...from },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as { error?: { message: string } } & StateSnapshot };
};
const tools = (threadId: string) => ({ [HOOK_HEADERS.threadId]: threadId });
const shell = (agent: string) => ({ [AGENT_HEADER]: agent });

test.each([
  ["a Codex, its tools", tools("codex1"), "claude1", "codex2"],
  ["a Codex, the ccx command", shell("codex"), "claude1", "codex2"],
  ["a Claude, its tools", tools("claude1"), "codex2", "claude2"],
  ["a Claude, the ccx command", shell("claude"), "codex2", "claude2"],
])("%s: reads, messages and forks its own kind only", async (_who, from, other, own) => {
  const each = [
    ["GET", "/transcript"],
    ["GET", "/history?q=x"],
    ["POST", "/prompt", { text: "hi" }],
    ["POST", "/fork", {}],
    ["PATCH", "", { title: "x" }],
  ] as const;
  for (const [method, path, body] of each) {
    const refused = await call(from, method, `/threads/${other}${path}`, body);
    expect(refused.status, `${method} ${path}`).toBe(403);
    expect(refused.body.error?.message).toContain("Ask the user to hand this over");
    expect((await call(from, method, `/threads/${own}${path}`, body)).status, `${method} ${path}`).not.toBe(403);
    // A person may do all of it.
    expect((await call({}, method, `/threads/${other}${path}`, body)).status).not.toBe(403);
  }
  expect(audit.entries.at(-1)).toMatchObject({ kind: "mcp.denied", to: other });
});

test("a thread that was handed over: not the conversation with its first agent either", async () => {
  const own = (session: string) => call(tools("codex1"), "GET", `/threads/codex1/transcript?sessionId=${session}`);
  expect((await own("new")).status).toBe(200);
  expect((await own("old")).status).toBe(403);
});

test("the list has the others without a word of what they are about", async () => {
  const seen = (await call(tools("codex1"), "GET", "/state")).body;
  expect(seen.threads.map((t) => [t.id, t.status])).toEqual(store.listThreads().map((t) => [t.id, t.status]));
  expect(seen.threads.find((t) => t.id === "claude1")?.title).toBe("Thread of Claude");
  expect(seen.threads.find((t) => t.id === "codex2")?.title).toBe("SECRET codex2");
  expect(seen.sessions.map((s) => s.id)).toEqual(["new"]);
  const claudes = (await call(shell("claude"), "GET", "/state")).body;
  expect(JSON.stringify(claudes)).not.toMatch(/SECRET (codex|note)/);
  expect((await call({}, "GET", "/state")).body.threads).toEqual(store.snapshot(1).threads);
  threads.snapshot = () => ({
    ...store.snapshot(1),
    waits: ["claude1", "codex2"].map((threadId) => ({ threadId, asked: [] })),
  });
  expect((await call(tools("codex1"), "GET", "/state")).body.waits?.map((w) => w.threadId)).toEqual(["codex2"]);
  threads.snapshot = () => store.snapshot(1);
  // Events would tell all of it.
  expect((await call(shell("codex"), "GET", "/events")).status).toBe(403);
});

test("it starts threads of its own agent, and need not say so", async () => {
  const start = async (from: Record<string, string>, body: object = {}) => {
    threads.calls.length = 0;
    const { status } = await call(from, "POST", "/threads", { projectId: "prj_1", ...body });
    return [status, (threads.calls[0]?.args[0] as { agent?: string } | undefined)?.agent];
  };
  expect(await start(tools("codex1"))).toEqual([201, "codex"]);
  expect(await start(tools("codex1"), { agent: "claude" })).toEqual([403, undefined]);
  expect(await start(tools("claude1"))).toEqual([201, undefined]);
  expect(await start(tools("claude1"), { agent: "codex" })).toEqual([403, undefined]);
  expect(await start({}, { agent: "codex" })).toEqual([201, "codex"]);
});

test("no agent hands a thread over, not even its own", async () => {
  threads.threads.set("claude1", makeThread({ id: "claude1", activeSessionId: "mine" }));
  for (const from of [tools("claude1"), shell("claude"), tools("gone")]) {
    expect((await call(from, "GET", "/threads/claude1/handoff?to=codex")).status).toBe(403);
    expect((await call(from, "POST", "/threads/claude1/handoff", { to: "codex", digest: "d" })).status).toBe(403);
    expect((await call(from, "POST", "/threads/claude1/handoff/undo")).status).toBe(403);
  }
  const digest = "digest-claude1";
  expect((await call({}, "GET", "/threads/claude1/handoff?to=codex")).body).toMatchObject({ digest });
  const over = await call({}, "POST", "/threads/claude1/handoff", { to: "codex", digest });
  expect(over).toMatchObject({ status: 200, body: { thread: { agent: "codex" } } });
  expect((await call({}, "POST", "/threads/claude1/handoff/undo")).status).toBe(200);
  expect((await call({}, "POST", "/threads/claude1/handoff", { to: "codex" })).status).toBe(400);
});

test("a stream that an agent opened while all threads were its own ends when another agent's thread begins", async () => {
  const all = store.listThreads().filter((t) => t.agent);
  for (const t of all) store.deleteThread(t.id);
  bus.publish("transcript.appended", { threadId: "codex2", sessionId: "gone", messages: [] }, "codex2");
  const open = (from: Record<string, string>) => {
    const headers = { authorization: `Bearer ${TOKEN}`, ...from };
    const url = `${srv.urls[0]?.replace("http", "ws")}/v1/events?since=0`;
    const ws = new WebSocket(url, { headers } as unknown as string);
    const got: string[] = [];
    let closed: string | undefined;
    ws.onmessage = (m) => void got.push(String(m.data));
    ws.onclose = (e) => {
      closed = `${e.code} ${e.reason}`;
    };
    return { ws, got, closed: () => closed };
  };
  const agent = open(shell("claude"));
  const person = open({});
  await waitUntil(() => agent.got.length > 0 && person.got.length > 0);
  // Nor what is still remembered of one that was deleted.
  expect(agent.got.join()).not.toContain("codex2");
  bus.publish("thread.updated", { thread: store.getThread("claude1") as Thread }, "claude1");
  await waitUntil(() => agent.got.length === 2);
  for (const t of all) {
    const thread = store.insertThread(t) ?? t;
    bus.publish("thread.created", { thread }, thread.id);
  }
  await waitUntil(() => agent.closed() !== undefined);
  expect(agent.closed()).toContain("1008");
  expect(agent.got).toHaveLength(2);
  expect(person.got.join()).toContain("SECRET codex1");
  person.ws.close();
});

test("the wall is asked about everything that names a thread or a conversation, and not about hooks", () => {
  const wall = new AgentWall({ store, audit });
  const url = (path: string) => new URL(`http://127.0.0.1/v1${path}`);
  store.insertPermission(makePermission({ id: "perm1", threadId: "claude1", sessionId: "mine" }));
  for (const path of ["/threads/claude1", "/threads/claude1/transcript", "/permissions/perm1/decision", "/events"]) {
    expect(() => wall.check("codex", url(path))).toThrow();
    expect(wall.concerns(url(path))).toBe(true);
  }
  expect(wall.concerns(url("/terminals/x"))).toBe(true);
  expect(wall.concerns(url("/projects?sessionId=mine"))).toBe(true);
  for (const path of ["/hooks/Stop", "/statusline", "/state"]) expect(wall.concerns(url(path))).toBe(false);
});
