import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Event, TranscriptMessage } from "@ccx/protocol";
import { InMemoryEventBus } from "../events";
import { LiveText } from "../hooks/live-text";
import { FakeThreadService, fakeThread } from "./fake";
import { parseSince, type RunningServer, selectSubprotocol, startServer, WS_APP_PROTOCOL } from "./index";

const TOKEN = "w".repeat(43);

let bus: InMemoryEventBus;
let threads: FakeThreadService;
let srv: RunningServer;
let wsBase: string;

beforeAll(() => {
  bus = new InMemoryEventBus({ bufferSize: 5 });
  threads = new FakeThreadService(bus);
  threads.threads.set("thr_a", fakeThread("thr_a"));
  srv = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, heartbeatMs: 50 });
  wsBase = (srv.urls[0] as string).replace("http://", "ws://");
});
afterAll(() => srv.stop());

interface Client {
  ws: WebSocket;
  messages: Event[];
  next(): Promise<Event>;
  /** Settles on open (resolve) or error (reject); attached at construction so no event is missed. */
  ready: Promise<void>;
  closed: Promise<{ code: number }>;
}

/** Bun's WebSocket client accepts `headers`; browsers only get `protocols`. */
function connect(opts: { query?: string; headers?: Record<string, string>; protocols?: string[] } = {}): Client {
  const ws = new WebSocket(`${wsBase}/v1/events${opts.query ?? ""}`, {
    headers: opts.headers,
    protocols: opts.protocols,
  } as unknown as string[]);
  const messages: Event[] = [];
  const waiters: Array<(e: Event) => void> = [];
  let read = 0;
  ws.addEventListener("message", (m) => {
    messages.push(JSON.parse(String(m.data)) as Event);
    waiters.shift()?.(messages[read++] as Event);
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    ws.addEventListener("close", (e) => resolve({ code: e.code }));
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
  ready.catch(() => {});
  return {
    ws,
    messages,
    ready,
    closed,
    next: () =>
      read < messages.length
        ? Promise.resolve(messages[read++] as Event)
        : new Promise<Event>((resolve) => waiters.push(resolve)),
  };
}

const authed = () => connect({ headers: { authorization: `Bearer ${TOKEN}` } });

describe("WS /v1/events", () => {
  test("rejects the upgrade without a valid token (header or subprotocol)", async () => {
    const attempts = [
      connect(),
      connect({ headers: { authorization: "Bearer nope" } }),
      connect({ protocols: [WS_APP_PROTOCOL, "ccx.bearer.nope"] }),
      connect({ query: `?token=${TOKEN}` }),
    ];
    for (const c of attempts) {
      await expect(c.ready).rejects.toThrow();
      expect(c.messages).toEqual([]);
    }
    expect(srv.events.connections).toBe(0);
    // Raw upgrade attempt gets a plain 401 before any handshake.
    const res = await fetch(`${srv.urls[0]}/v1/events`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    expect(res.status).toBe(401);
  });

  test("sends a snapshot first, then live events within 1s", async () => {
    const c = authed();
    const first = await c.next();
    expect(first.type).toBe("snapshot");
    expect(first.seq).toBe(bus.lastSeq);
    if (first.type === "snapshot") expect(first.payload.state.threads.map((t) => t.id)).toContain("thr_a");

    const t0 = performance.now();
    bus.publish("thread.status", { threadId: "thr_a", status: "working" }, "thr_a");
    const ev = await c.next();
    const latency = performance.now() - t0;
    expect(ev).toMatchObject({ type: "thread.status", threadId: "thr_a", payload: { status: "working" } });
    expect(ev.seq).toBe(first.seq + 1);
    expect(latency).toBeLessThan(1000);
    c.ws.close();
    await c.closed;
  });

  test("events published by HTTP routes reach the stream in order", async () => {
    const c = authed();
    await c.next(); // snapshot
    const res = await fetch(`${srv.urls[0]}/v1/threads/thr_a/fork`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(201);
    const ev = await c.next();
    expect(ev.type).toBe("thread.created");
    c.ws.close();
    await c.closed;
  });

  test("subprotocol auth selects ccx.v1 and never echoes the token when ccx.v1 is offered", async () => {
    const c = connect({ protocols: [WS_APP_PROTOCOL, `ccx.bearer.${TOKEN}`] });
    await c.ready;
    expect(c.ws.protocol).toBe(WS_APP_PROTOCOL);
    expect((await c.next()).type).toBe("snapshot");
    c.ws.close();
    await c.closed;
  });

  test("?since replays buffered events instead of a snapshot; too old → snapshot", async () => {
    const from = bus.lastSeq;
    bus.publish("thread.status", { threadId: "thr_a", status: "idle" }, "thr_a");
    bus.publish("thread.status", { threadId: "thr_a", status: "needs_input" }, "thr_a");
    const c = connect({ query: `?since=${from}`, headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await c.next()).seq).toBe(from + 1);
    expect((await c.next()).seq).toBe(from + 2);
    c.ws.close();

    for (let i = 0; i < 6; i++) bus.publish("thread.status", { threadId: "thr_a", status: "idle" }, "thr_a");
    const stale = connect({ query: `?since=${from}`, headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await stale.next()).type).toBe("snapshot");
    const bogus = connect({ query: "?since=abc", headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await bogus.next()).type).toBe("snapshot");
    stale.ws.close();
    bogus.ws.close();
    await Promise.all([c.closed, stale.closed, bogus.closed]);
  });

  test("a client that says what it shows gets the other transcripts without tool calls and results", async () => {
    const at = { sessionId: "s", ts: 1 };
    const messages = [
      { kind: "user", uuid: "1", text: "go", ...at },
      { kind: "tool_result", uuid: "2", toolUseId: "t", content: "x".repeat(20_000), isError: false, ...at },
      { kind: "assistant_text", uuid: "3", text: "done", ...at },
    ] as TranscriptMessage[];
    const say = (threadId: string, agentId?: string) =>
      bus.publish("transcript.appended", { threadId, sessionId: "s", agentId, messages }, threadId);
    const [all, some] = [authed(), authed()];
    await Promise.all([all.next(), some.next()]);
    some.ws.send("not json");
    some.ws.send(JSON.stringify({ watch: [{ threadId: "thr_a" }, { threadId: "thr_b", agentId: "a1" }] }));
    await Bun.sleep(50);
    say("thr_a");
    say("thr_b");
    say("thr_b", "a1");
    const kinds = async (c: Client) => {
      const e = await c.next();
      if (e.type !== "transcript.appended") throw new Error(e.type);
      return [e.payload.messages.length, e.payload.omitted];
    };
    expect([await kinds(some), await kinds(some), await kinds(some)]).toEqual([
      [3, undefined],
      [2, true],
      [3, undefined],
    ]);
    expect([await kinds(all), await kinds(all), await kinds(all)]).toEqual([
      [3, undefined],
      [3, undefined],
      [3, undefined],
    ]);
    all.ws.close();
    some.ws.close();
    await Promise.all([all.closed, some.closed]);
  });

  test("a client that connects gets the reply being written whole, only itself and once; then the next part", async () => {
    const live = new LiveText(bus, 5);
    const hooks = { ingest: async () => ({ ok: true }), liveReplies: () => live.whole() };
    const s = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, hooks, heartbeatMs: 0 });
    const base = (s.urls[0] as string).replace("http://", "ws://");
    const at = (query = "") => {
      const ws = new WebSocket(`${base}/v1/events${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      } as unknown as string[]);
      const got: Event[] = [];
      ws.addEventListener("message", (m) => got.push(JSON.parse(String(m.data)) as Event));
      return { ws, got };
    };
    const onBus: Event[] = [];
    const off = bus.subscribe((e) => onBus.push(e));
    const from = bus.lastSeq;
    const take = (index: number, delta: string) =>
      live.take("thr_a", "s1", { message_id: "m1", index, delta, final: false });
    take(0, "a\n");
    take(1, "b\n");
    await Bun.sleep(30);
    const fresh = at();
    const replayed = at(`?since=${from}`);
    await Bun.sleep(50);
    take(2, "c\n");
    await Bun.sleep(50);
    const partials = (got: Event[]) =>
      got.flatMap((e) => (e.type === "transcript.partial" ? [[e.payload.part, e.payload.text, e.payload.whole]] : []));
    expect(fresh.got[0]?.type).toBe("snapshot");
    expect(partials(fresh.got)).toEqual([
      [1, "a\nb\n", true],
      [2, "c\n", undefined],
    ]);
    // Its replay holds every part already.
    expect(partials(replayed.got)).toEqual([
      [0, "a\n", undefined],
      [1, "b\n", undefined],
      [2, "c\n", undefined],
    ]);
    expect(onBus.filter((e) => e.type === "transcript.partial" && e.payload.whole)).toEqual([]);
    off();
    live.close();
    fresh.ws.close();
    replayed.ws.close();
    await s.stop();
  });

  test("heartbeat pings connected clients", async () => {
    const c = authed();
    await c.next();
    await new Promise<void>((resolve) => {
      (c.ws as unknown as EventTarget).addEventListener("ping", () => resolve());
    });
    c.ws.close();
    await c.closed;
  });

  test("closing a client unsubscribes it; stop() closes the rest with 1001", async () => {
    const s = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, heartbeatMs: 0 });
    const url = `${(s.urls[0] as string).replace("http://", "ws://")}/v1/events`;
    const a = new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}` } } as unknown as string[]);
    await new Promise((r) => a.addEventListener("message", r, { once: true }));
    expect(s.events.connections).toBe(1);
    const closed = new Promise<number>((r) => a.addEventListener("close", (e) => r(e.code)));
    await s.stop();
    expect(await closed).toBe(1001);
    expect(s.events.connections).toBe(0);
  });
});

describe("helpers", () => {
  test("parseSince", () => {
    expect(parseSince(null)).toBeUndefined();
    expect(parseSince("")).toBeUndefined();
    expect(parseSince("-1")).toBeUndefined();
    expect(parseSince("1e3")).toBeUndefined();
    expect(parseSince("0")).toBe(0);
    expect(parseSince("42")).toBe(42);
    expect(parseSince("9".repeat(20))).toBeUndefined();
  });

  test("selectSubprotocol", () => {
    expect(selectSubprotocol(null)).toBeUndefined();
    expect(selectSubprotocol(`ccx.bearer.x, ${WS_APP_PROTOCOL}`)).toBe(WS_APP_PROTOCOL);
    // C12: the bearer token is never echoed back.
    expect(selectSubprotocol("ccx.bearer.x")).toBeUndefined();
    expect(selectSubprotocol("ccx.bearer.x, other")).toBe("other");
  });
});
