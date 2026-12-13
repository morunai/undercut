import type { Event, PermissionRequest, StateSnapshot } from "@ccx/protocol";
import { describe, expect, it, vi } from "vitest";
import { WsPtyTransport } from "@/terminal/pty-transport";
import type { TerminalStatus } from "@/terminal/transport";
import { allowedOrigin, daemonTarget } from "../../daemon-proxy";
import { DaemonHttpError, LiveDaemonClient, WS_PROTOCOL } from "./live";
import { emptyState } from "./reduce";

/** Minimal WebSocket double: records the URL, protocols and frames; tests drive the handlers. */
class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  closed?: number;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(
    readonly url: URL,
    readonly protocols: string[],
  ) {
    FakeSocket.instances.push(this);
  }
  send(frame: string | Uint8Array) {
    this.sent.push(frame);
  }
  close(code?: number) {
    this.closed = code ?? 1000;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const asWs = FakeSocket as unknown as typeof WebSocket;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("LiveDaemonClient", () => {
  it("calls the protocol routes on the page origin and never sends a token", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/v1/state")) return jsonResponse({ ...emptyState(), seq: 7 } satisfies StateSnapshot);
      if (String(url).includes("/transcript"))
        return jsonResponse({ threadId: "thr_1", sessionId: "ses_1", messages: [] });
      return jsonResponse({ ok: true });
    }) as unknown as typeof globalThis.fetch;
    const client = new LiveDaemonClient({ baseUrl: "http://localhost:1420", fetch, WebSocket: asWs });

    expect((await client.getState()).seq).toBe(7);
    await client.openThread("thr_1");
    await client.trustThread("thr_1");
    await client.prompt("thr_1", { text: "hi" });
    await client.getTranscript("thr_1", { agentId: "agt_1", cursor: "c1" });

    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual([
      "GET http://localhost:1420/v1/state",
      "POST http://localhost:1420/v1/threads/thr_1/open",
      "POST http://localhost:1420/v1/threads/thr_1/trust",
      "POST http://localhost:1420/v1/threads/thr_1/prompt",
      "GET http://localhost:1420/v1/threads/thr_1/transcript?agentId=agt_1&cursor=c1",
    ]);
    for (const c of calls) expect(JSON.stringify(c.init?.headers ?? {})).not.toMatch(/authorization/i);
  });

  it("binds a permission decision to id, threadId and inputDigest", async () => {
    const fetch = vi.fn(async () => jsonResponse({ permission: {} })) as unknown as typeof globalThis.fetch;
    const client = new LiveDaemonClient({ baseUrl: "http://localhost:1420", fetch, WebSocket: asWs });
    const p = { id: "prm_1", threadId: "thr_1", inputDigest: "a".repeat(64) } as PermissionRequest;
    await client.decidePermission(p, "deny", "no");
    const [url, init] = (fetch as unknown as { mock: { calls: [URL, RequestInit][] } }).mock.calls[0] ?? [];
    expect(String(url)).toBe("http://localhost:1420/v1/permissions/prm_1");
    expect(JSON.parse(String(init?.body))).toEqual({
      decision: "deny",
      threadId: "thr_1",
      inputDigest: "a".repeat(64),
      message: "no",
    });
  });

  it("surfaces the daemon's error code", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({ error: { code: "conflict", message: "a dialog is on screen" } }, 409),
    ) as unknown as typeof globalThis.fetch;
    const client = new LiveDaemonClient({ baseUrl: "http://localhost:1420", fetch, WebSocket: asWs });
    const err = await client.prompt("thr_1", { text: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect(err).toMatchObject({ status: 409, code: "conflict", message: "a dialog is on screen" });
  });

  it("opens WS /v1/events with the ccx.v1 subprotocol and resumes with ?since after a drop", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    let clock = 0;
    const client = new LiveDaemonClient({ baseUrl: "http://localhost:1420", WebSocket: asWs, now: () => clock });
    const events: Event[] = [];
    const states: string[] = [];
    client.onConnectionChange((s) => states.push(s.status));
    client.subscribe((e) => events.push(e));

    const first = FakeSocket.instances[0];
    expect(String(first?.url)).toBe("ws://localhost:1420/v1/events");
    expect(first?.protocols).toEqual([WS_PROTOCOL]);
    first?.open();
    first?.onmessage?.({
      data: JSON.stringify({ type: "thread.deleted", seq: 41, ts: 1, payload: { threadId: "t" } }),
    });
    expect(events).toHaveLength(1);

    first?.onclose?.();
    expect(states.at(-1)).toBe("reconnecting");
    vi.advanceTimersByTime(1_000);
    expect(String(FakeSocket.instances[1]?.url)).toBe("ws://localhost:1420/v1/events?since=41");

    // Still failing after timing.reconnect-escalate: "down".
    clock = 11_000;
    FakeSocket.instances[1]?.onclose?.();
    expect(states.at(-1)).toBe("down");
    client.close();
    vi.useRealTimers();
  });
});

describe("WsPtyTransport", () => {
  it("attaches with size, sends binary input and JSON control frames, and maps server messages", () => {
    FakeSocket.instances = [];
    const transport = new WsPtyTransport({ baseUrl: "http://localhost:1420", WebSocket: asWs });
    const session = transport.attach("thr_1", { cols: 120, rows: 40 });
    const ws = FakeSocket.instances[0];
    expect(String(ws?.url)).toBe("ws://localhost:1420/v1/threads/thr_1/pty?cols=120&rows=40");
    expect(ws?.binaryType).toBe("arraybuffer");

    const statuses: TerminalStatus[] = [];
    const bytes: Uint8Array[] = [];
    session.onStatus((s) => statuses.push(s));
    session.onData((b) => bytes.push(b));

    session.write("ls\r"); // queued until open
    ws?.open();
    session.resize({ cols: 100, rows: 30 });
    session.select("thr_2");
    expect(ws?.sent[0]).toEqual(new TextEncoder().encode("ls\r"));
    expect(ws?.sent.slice(1).map((f) => JSON.parse(String(f)))).toEqual([
      { type: "resize", cols: 100, rows: 30 },
      { type: "select", threadId: "thr_2" },
    ]);

    ws?.onmessage?.({ data: JSON.stringify({ type: "selected", threadId: "thr_2", viewSession: "ccx-view-1" }) });
    ws?.onmessage?.({ data: new TextEncoder().encode("hello").buffer });
    ws?.onmessage?.({ data: JSON.stringify({ type: "exit", code: 0 }) });
    expect(new TextDecoder().decode(bytes[0])).toBe("hello");
    expect(statuses.map((s) => s.state)).toEqual(["attaching", "attaching", "ready", "exited"]);

    session.dispose();
    expect(ws?.closed).toBe(1000);
  });
});

describe("LiveDaemonClient projects and lanes (ADR 0003)", () => {
  it("registers a project and opens a lane shell through the protocol routes", async () => {
    const calls: Array<{ method?: string; url: string; body?: unknown }> = [];
    const project = { id: "prj_1", name: "acme", repoPath: "/w/acme", kind: "workspace", createdAt: 1, pinned: false };
    const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      calls.push({
        method: init?.method,
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (String(url).endsWith("/v1/projects")) return jsonResponse({ project }, 201);
      return jsonResponse({
        ok: true,
        laneId: "lane_0123456789abcdef",
        tmuxWindow: "lane_0123456789abcdef",
        created: true,
      });
    }) as unknown as typeof globalThis.fetch;
    const client = new LiveDaemonClient({ baseUrl: "http://localhost:1420", fetch, WebSocket: asWs });

    expect(await client.createProject({ repoPath: "/w/acme" })).toEqual(project);
    expect((await client.openLaneShell("lane_0123456789abcdef")).created).toBe(true);
    expect(calls).toEqual([
      { method: "POST", url: "http://localhost:1420/v1/projects", body: { repoPath: "/w/acme" } },
      { method: "POST", url: "http://localhost:1420/v1/lanes/lane_0123456789abcdef/shell", body: undefined },
    ]);
  });

  it("attaches a pane that starts on a lane through WS /v1/lanes/:id/pty", () => {
    FakeSocket.instances = [];
    const transport = new WsPtyTransport({ baseUrl: "http://localhost:1420", WebSocket: asWs });
    const session = transport.attach("lane_0123456789abcdef", { cols: 80, rows: 24 });
    expect(String(FakeSocket.instances[0]?.url)).toBe(
      "ws://localhost:1420/v1/lanes/lane_0123456789abcdef/pty?cols=80&rows=24",
    );
    session.dispose();
  });
});

describe("daemon-proxy", () => {
  it("only forwards same-origin dev/preview pages", () => {
    expect(allowedOrigin("http://localhost:1420", [1420])).toBe(true);
    expect(allowedOrigin("http://127.0.0.1:1420", [1420])).toBe(true);
    expect(allowedOrigin("https://evil.example", [1420])).toBe(false);
    expect(allowedOrigin("http://localhost:3000", [1420])).toBe(false);
    expect(allowedOrigin(undefined, [1420])).toBe(true);
  });

  it("targets the loopback daemon port by default", () => {
    expect(daemonTarget({})).toBe("http://127.0.0.1:47800");
    expect(daemonTarget({ CCX_PORT: "5000" })).toBe("http://127.0.0.1:5000");
  });
});
