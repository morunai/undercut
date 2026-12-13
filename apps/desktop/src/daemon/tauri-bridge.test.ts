import { describe, expect, it } from "vitest";
import { daemonMode } from "./create-client";
import { createTauriFetch, createTauriWebSocket, FRAME, TAURI_DAEMON_BASE, type TauriIpc } from "./tauri-bridge";

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

/** Fake IPC: records invokes, lets the test answer them and push channel frames. */
function fakeIpc(answer: (c: Call) => unknown = () => undefined) {
  const calls: Call[] = [];
  const channels: Array<(f: ArrayBuffer) => void> = [];
  const ipc: TauriIpc = {
    invoke: <T>(cmd: string, args: Record<string, unknown> = {}) => {
      const call = { cmd, args };
      calls.push(call);
      try {
        const v = answer(call);
        return v instanceof Promise ? (v as Promise<T>) : Promise.resolve(v as T);
      } catch (e) {
        return Promise.reject(e);
      }
    },
    channel: (onMessage) => {
      channels.push(onMessage);
      return { id: channels.length - 1 };
    },
  };
  const push = (ch: number, tag: number, payload: Uint8Array | string = new Uint8Array()) => {
    const bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
    const f = new Uint8Array(bytes.length + 1);
    f[0] = tag;
    f.set(bytes, 1);
    channels[ch]?.(f.buffer);
  };
  return { ipc, calls, push };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("daemonMode", () => {
  it("defaults to live in Tauri and mock in a browser", () => {
    expect(daemonMode("", undefined, true)).toBe("live");
    expect(daemonMode("", undefined, false)).toBe("mock");
  });
  it("mock in Tauri only when asked explicitly", () => {
    expect(daemonMode("?daemon=mock", undefined, true)).toBe("mock");
    expect(daemonMode("", "mock", true)).toBe("mock");
    expect(daemonMode("?daemon=bogus", undefined, true)).toBe("live");
    expect(daemonMode("?daemon=live", undefined, false)).toBe("live");
  });
});

describe("createTauriFetch", () => {
  it("forwards method, path+query and body; never a host or headers", async () => {
    const { ipc, calls } = fakeIpc(() => ({ status: 201, contentType: "application/json", body: '{"ok":true}' }));
    const f = createTauriFetch(ipc);
    const res = await f(new URL("/v1/threads?x=1", TAURI_DAEMON_BASE), {
      method: "post",
      headers: { "content-type": "application/json", authorization: "Bearer nope" },
      body: '{"a":1}',
    });
    expect(calls).toEqual([
      { cmd: "daemon_fetch", args: { request: { method: "POST", path: "/v1/threads?x=1", body: '{"a":1}' } } },
    ]);
    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("maps 204 to a null body and IPC failures to TypeError", async () => {
    const ok = createTauriFetch(fakeIpc(() => ({ status: 204, body: "" })).ipc);
    expect((await ok(`${TAURI_DAEMON_BASE}/v1/threads/t/open`, { method: "POST" })).status).toBe(204);
    const down = createTauriFetch(
      fakeIpc(() => {
        throw "daemon unreachable: connection refused";
      }).ipc,
    );
    await expect(down(`${TAURI_DAEMON_BASE}/v1/state`)).rejects.toBeInstanceOf(TypeError);
  });
});

describe("createTauriWebSocket", () => {
  it("opens, delivers text and binary frames, and reports the close code", async () => {
    const { ipc, calls, push } = fakeIpc((c) => (c.cmd === "ws_open" ? 7 : undefined));
    const WS = createTauriWebSocket(ipc);
    const ws = new WS(new URL("ws://ccx-daemon.invalid/v1/threads/t1/pty?cols=80&rows=24"), ["ccx.v1"]);
    ws.binaryType = "arraybuffer";
    const seen: unknown[] = [];
    ws.onopen = () => seen.push("open");
    ws.onmessage = (m) => seen.push(m.data);
    ws.onclose = (e) => seen.push(["close", e.code, e.reason]);
    expect(calls[0]?.cmd).toBe("ws_open");
    expect(calls[0]?.args.path).toBe("/v1/threads/t1/pty?cols=80&rows=24");
    expect(ws.readyState).toBe(ws.CONNECTING);
    expect(() => ws.send("x")).toThrow();

    push(0, FRAME.open, "ccx.v1");
    expect(ws.readyState).toBe(ws.OPEN);
    expect(ws.protocol).toBe("ccx.v1");
    push(0, FRAME.text, '{"type":"ready"}');
    push(0, FRAME.binary, new Uint8Array([27, 91, 72]));
    push(0, FRAME.close, new Uint8Array([0x11, 0x31, ...new TextEncoder().encode("rotated")])); // 4401
    expect(seen[0]).toBe("open");
    expect(seen[1]).toBe('{"type":"ready"}');
    expect(new Uint8Array(seen[2] as ArrayBuffer)).toEqual(new Uint8Array([27, 91, 72]));
    expect(seen[3]).toEqual(["close", 4401, "rotated"]);
    expect(ws.readyState).toBe(ws.CLOSED);
  });

  it("keeps send order with one invoke in flight, then closes after the queued frames", async () => {
    let release: () => void = () => {};
    const { ipc, calls, push } = fakeIpc((c) => {
      if (c.cmd === "ws_open") return 3;
      if (c.cmd === "ws_send" && calls.filter((x) => x.cmd === "ws_send").length === 1) {
        return new Promise<void>((r) => {
          release = r;
        });
      }
      return undefined;
    });
    const WS = createTauriWebSocket(ipc);
    const ws = new WS("ws://ccx-daemon.invalid/v1/events");
    await tick();
    push(0, FRAME.open);
    ws.send("a");
    ws.send(new Uint8Array([1, 2]));
    ws.send("c");
    ws.close(1000);
    ws.send("dropped");
    expect(calls.filter((c) => c.cmd !== "ws_open")).toEqual([
      { cmd: "ws_send", args: { id: 3, frames: [{ text: "a" }] } },
    ]);
    release();
    await tick();
    await tick();
    expect(calls.filter((c) => c.cmd !== "ws_open")).toEqual([
      { cmd: "ws_send", args: { id: 3, frames: [{ text: "a" }] } },
      { cmd: "ws_send", args: { id: 3, frames: [{ binary: [1, 2] }, { text: "c" }] } },
      { cmd: "ws_close", args: { id: 3, code: 1000, reason: null } },
    ]);
  });

  it("an open that the bridge refuses ends as an abnormal close", async () => {
    const { ipc } = fakeIpc(() => {
      throw "refusing daemon path";
    });
    const WS = createTauriWebSocket(ipc);
    const ws = new WS("ws://ccx-daemon.invalid/v2/nope");
    const events: string[] = [];
    ws.addEventListener("error", () => events.push("error"));
    ws.onclose = (e) => events.push(`close ${e.code}`);
    await tick();
    expect(events).toEqual(["error", "close 1006"]);
  });
});
