/** Holding the terminal of a client that is behind, through the real server (its websocket handler is a shared one). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { InMemoryEventBus } from "../events";
import type { PtyBridge, PtyRole, PtySession, PtySize } from "../interfaces";
import { FakeThreadService, fakeThread } from "../server/fake";
import { type RunningServer, startServer } from "../server/index";
import { slowWsClient } from "../testing";
import { waitUntil } from "../tmux/testkit";
import { type PtyWsData, PtyWsHandler } from "./ws";

const TOKEN = "p".repeat(43);

/** A terminal that prints numbered lines when asked, and notes when it is held. */
class FakeSession implements PtySession {
  readonly viewSession = "ccx-view-fake";
  role: PtyRole = "primary";
  readonly exited = new Promise<number | null>(() => {});
  readonly holds: boolean[] = [];
  closed = 0;
  private line = 0;
  constructor(
    readonly id: string,
    readonly threadId: string,
    readonly size: PtySize,
    private readonly onData: (chunk: Uint8Array) => void,
  ) {}
  get held(): boolean {
    return this.holds.at(-1) ?? false;
  }
  /** Prints `count` lines, or until held (`late`: what was read before the terminal stopped); all lines so far. */
  print(count: number, late = false): number {
    for (let i = 0; i < count && (late || !this.held); i++) {
      this.onData(new TextEncoder().encode(`${String(this.line++).padEnd(1000, ".")}\n`));
    }
    return this.line;
  }
  hold(on: boolean): void {
    this.holds.push(on);
  }
  /** What tmux takes to change the size. */
  static roleDelay = 0;
  async setRole(role: PtyRole): Promise<void> {
    await Bun.sleep(FakeSession.roleDelay);
    this.role = role;
  }
  readonly typed: string[] = [];
  write(input: string | Uint8Array): void {
    this.typed.push(typeof input === "string" ? input : new TextDecoder().decode(input));
  }
  resize(): void {}
  async select(): Promise<void> {}
  async close(): Promise<void> {
    this.closed++;
  }
}

let sessions: FakeSession[];
/** What a terminal does before `open` resolves. */
let attaching: (s: FakeSession) => Promise<void>;
let srv: RunningServer;
let pty: PtyWsHandler;

beforeEach(() => {
  sessions = [];
  attaching = async () => {};
  const bridge: PtyBridge = {
    open: async (threadId, size, onData) => {
      const s = new FakeSession(`pty-${sessions.length}`, threadId, size, onData);
      sessions.push(s);
      await attaching(s);
      return s;
    },
    closeAll: async () => {},
  };
  pty = new PtyWsHandler(bridge);
  const bus = new InMemoryEventBus();
  const threads = new FakeThreadService(bus);
  threads.threads.set("thr_a", fakeThread("thr_a"));
  srv = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, pty, heartbeatMs: 0 });
});
afterEach(() => srv.stop());

const connect = () => slowWsClient(srv.port, "/v1/threads/thr_a/pty", { authorization: `Bearer ${TOKEN}` });
type Client = Awaited<ReturnType<typeof connect>>;
const ready = (c: Client) => waitUntil(() => c.frames.some((f) => f.text && f.data.includes('"ready"')));
const output = (c: Client) => Buffer.concat(c.frames.filter((f) => !f.text).map((f) => f.data)).toString("utf8");
const lines = (count: number) => Array.from({ length: count }, (_, i) => `${String(i).padEnd(1000, ".")}\n`).join("");

/** Prints until the client is behind. */
async function fill(s: FakeSession): Promise<void> {
  await waitUntil(() => {
    s.print(200);
    return s.held;
  });
}

test("keys typed while a terminal attaches arrive in order", async () => {
  FakeSession.roleDelay = 30; // alone and a viewer: it gets the size, which takes a while
  attaching = async (s) => {
    s.role = "viewer";
    await Bun.sleep(20);
  };
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/v1/threads/thr_a/pty`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  } as never);
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  const keys = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (const key of keys) {
    ws.send(new TextEncoder().encode(key));
    await Bun.sleep(2);
  }
  await waitUntil(() => sessions[0]?.typed.join("").length === keys.length);
  expect(sessions[0]?.typed.join("")).toBe(keys);
  ws.close();
  FakeSession.roleDelay = 0;
});

describe("a client that is behind", () => {
  test("holds its own terminal only, goes on when it caught up, and gets everything in order", async () => {
    const [slow, other] = [await connect(), await connect()];
    await Promise.all([ready(slow), ready(other)]);
    const [a, b] = sessions as [FakeSession, FakeSession];
    slow.pause();
    await fill(a);
    expect(a.holds).toEqual([true]);
    a.print(3, true); // still sent, and no second hold
    expect(a.holds).toEqual([true]);
    await Bun.sleep(50);
    expect(a.held).toBe(true);
    b.print(20);
    await waitUntil(() => output(other) === lines(20));
    expect(b.holds).toEqual([]);

    slow.resume();
    await waitUntil(() => !a.held);
    expect(a.holds).toEqual([true, false]);
    const total = a.print(5);
    await waitUntil(() => output(slow).length >= total * 1001);
    expect(output(slow) === lines(total)).toBe(true);
    slow.socket.destroy();
    other.socket.destroy();
    await waitUntil(() => a.closed === 1 && b.closed === 1);
  });

  test("while its terminal is still attaching: held as soon as there is one; closing lets go of it", async () => {
    let attached = () => {};
    attaching = () =>
      new Promise((resolve) => {
        attached = resolve;
      });
    const c = await connect();
    c.pause();
    const [s] = (await waitUntil(() => sessions.length === 1 && sessions)) as [FakeSession];
    const [ws] = (pty as unknown as { sockets: Set<ServerWebSocket<PtyWsData>> }).sockets;
    await waitUntil(() => {
      if (!ws?.data.held) s.print(200);
      return ws?.data.held;
    });
    expect(s.holds).toEqual([]);
    attached();
    await waitUntil(() => s.held);
    c.socket.destroy();
    await waitUntil(() => s.closed === 1);
    expect(pty.connections).toBe(0);
  });
});
