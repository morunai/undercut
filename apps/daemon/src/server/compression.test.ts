/** WebSocket compression: sockets from another device go out deflated when the client offers it; this Mac's never. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { InMemoryEventBus } from "../events";
import type { PtyBridge } from "../interfaces";
import { PtyWsHandler } from "../pty/ws";
import { FakeThreadService, fakeThread } from "./fake";
import { type AnyWsData, combinedWebSocket, createFetchHandler, EventStream } from "./index";

const TOKEN = "c".repeat(43);

// A tmux redraw: cursor moves, colours and a screen of text.
const FRAME = new TextEncoder().encode(
  Array.from(
    { length: 40 },
    (_, i) =>
      `\x1b[${i + 1};1H\x1b[38;5;245m${`  ${i} │ const value = compute(item, options); // line `.repeat(2)}\x1b[0m\x1b[K`,
  ).join(""),
);

let bus: InMemoryEventBus;
let threads: FakeThreadService;
let events: EventStream;
let pty: PtyWsHandler;
const servers: Server<AnyWsData>[] = [];

/** Counts what the server writes to the client on the TCP connection. */
function countingProxy(port: number) {
  const counter = { bytes: 0 };
  const proxy = Bun.listen<{ up?: Bun.Socket<undefined>; early: Uint8Array[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(s) {
        s.data = { early: [] };
        const up = await Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            data(_u, d) {
              counter.bytes += d.length;
              s.write(d);
            },
            close() {
              s.end();
            },
          },
        });
        for (const b of s.data.early) up.write(b);
        s.data.up = up;
      },
      data(s, d) {
        if (s.data.up) s.data.up.write(d);
        else s.data.early.push(new Uint8Array(d));
      },
      close(s) {
        s.data.up?.end();
      },
    },
  });
  return { proxy, counter };
}

function serve(listener: "local" | "remote"): number {
  const server = Bun.serve<AnyWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createFetchHandler({
      token: TOKEN,
      listener,
      threads,
      pty: true,
      sizeControl: pty,
      peerCheck: async () => "allow",
      health: { version: "x", startedAt: 0 },
    }),
    websocket: combinedWebSocket(events.handler, pty.handler),
  });
  servers.push(server);
  return server.port as number;
}

beforeAll(() => {
  bus = new InMemoryEventBus();
  threads = new FakeThreadService(bus);
  threads.threads.set("thr_a", fakeThread("thr_a"));
  events = new EventStream({ bus, threads, clock: { now: () => 0 } as never, heartbeatMs: 0 });
  // A terminal that sends one redraw and then stays open.
  const bridge = {
    open: (_id: string, _size: unknown, onData: (chunk: Uint8Array) => void) => {
      onData(FRAME);
      return new Promise(() => {});
    },
  } as unknown as PtyBridge;
  pty = new PtyWsHandler(bridge);
});
afterAll(() => {
  events.closeAll();
  for (const s of servers) s.stop(true);
});

async function receive(opts: { listener: "local" | "remote"; deflate: boolean; path: string; binary: boolean }) {
  const { proxy, counter } = countingProxy(serve(opts.listener));
  const host = opts.listener === "remote" ? `100.64.0.5:${proxy.port}` : `127.0.0.1:${proxy.port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}${opts.path}`, {
    perMessageDeflate: opts.deflate,
    headers: { host, authorization: `Bearer ${TOKEN}` },
  } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const data = await new Promise<string | Uint8Array>((resolve, reject) => {
    ws.addEventListener("message", (m) => {
      if (opts.binary === (typeof m.data !== "string")) {
        resolve(typeof m.data === "string" ? m.data : new Uint8Array(m.data as ArrayBuffer));
      }
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
  await Bun.sleep(30);
  const result = { data, bytes: counter.bytes, extensions: ws.extensions };
  ws.close();
  proxy.stop(true);
  return result;
}

describe("WebSocket compression", () => {
  test("terminal: compressed only for a remote client that offers it, and arrives unchanged", async () => {
    const path = "/v1/threads/thr_a/pty?cols=80&rows=40";
    const remote = await receive({ listener: "remote", deflate: true, path, binary: true });
    expect(remote.extensions).toContain("permessage-deflate");
    expect(remote.data).toEqual(FRAME);
    expect(remote.bytes).toBeLessThan(FRAME.length / 3);

    const plain = await receive({ listener: "remote", deflate: false, path, binary: true });
    expect(plain.data).toEqual(FRAME);
    expect(plain.bytes).toBeGreaterThan(FRAME.length);

    const local = await receive({ listener: "local", deflate: true, path, binary: true });
    expect(local.data).toEqual(FRAME);
    expect(local.bytes).toBeGreaterThan(FRAME.length);
  });

  test("events: the snapshot is compressed only for a remote client that offers it", async () => {
    const remote = await receive({ listener: "remote", deflate: true, path: "/v1/events", binary: false });
    const plain = await receive({ listener: "remote", deflate: false, path: "/v1/events", binary: false });
    const local = await receive({ listener: "local", deflate: true, path: "/v1/events", binary: false });
    for (const r of [remote, plain, local]) expect(JSON.parse(r.data as string).type).toBe("snapshot");
    const size = new TextEncoder().encode(plain.data as string).length;
    expect(remote.data).toEqual(plain.data);
    expect(remote.bytes).toBeLessThan(plain.bytes);
    expect(plain.bytes).toBeGreaterThan(size);
    expect(local.bytes).toBeGreaterThan(size);
  });
});
