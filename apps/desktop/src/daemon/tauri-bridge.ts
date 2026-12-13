/**
 * Daemon access inside the Tauri app (ADR 0002 D10.1). There is no Vite proxy in the packaged app and the webview
 * must never hold the token, so REST and both WebSockets (events, PTY) go over Tauri IPC to the Rust side
 * (src-tauri/src/bridge.rs), which reads `$CCX_HOME/token` and talks to the daemon itself.
 *
 * This module turns that IPC into a `fetch` and a `WebSocket` lookalike, so `LiveDaemonClient` and `WsPtyTransport`
 * run unchanged (they take both as options). URLs handed to them use the placeholder origin
 * `TAURI_DAEMON_BASE`; only the path + query is forwarded. If something bypassed the shim and used the real
 * `fetch`/`WebSocket` with that origin, the CSP (`connect-src 'self' ipc:`) and DNS would both refuse it.
 */
import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";

/** Placeholder origin for daemon URLs in the Tauri build; never contacted directly. */
export const TAURI_DAEMON_BASE = "http://ccx-daemon.invalid";

/** Kinds of the raw frames bridge.rs sends on a socket's channel: `[tag, ...payload]`. */
export const FRAME = { open: 0, text: 1, binary: 2, error: 3, close: 4 } as const;

const ABNORMAL_CLOSURE = 1006;
/** Statuses whose Response must have a null body. */
const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** What the shim needs from `@tauri-apps/api/core` (injectable for tests). */
export interface TauriIpc {
  invoke: Invoke;
  /** Creates a channel whose messages (raw frames) go to `onMessage`; passed to `invoke` as an argument. */
  channel(onMessage: (frame: ArrayBuffer) => void): unknown;
}

const defaultIpc: TauriIpc = {
  invoke: tauriInvoke,
  channel: (onMessage) => new Channel<ArrayBuffer>(onMessage),
};

interface FetchResult {
  status: number;
  contentType?: string | null;
  body: string;
}

function pathOf(input: string | URL): string {
  const u = new URL(String(input), TAURI_DAEMON_BASE);
  return u.pathname + u.search;
}

/** A `fetch` that goes through `daemon_fetch`. Network failures reject with a TypeError, like `fetch`. */
export function createTauriFetch(ipc: TauriIpc = defaultIpc): typeof fetch {
  const tauriFetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" || input instanceof URL ? input : input.url;
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = init.body;
    if (body !== undefined && body !== null && typeof body !== "string") {
      throw new TypeError("tauri daemon fetch: only string bodies are supported");
    }
    let res: FetchResult;
    try {
      res = await ipc.invoke<FetchResult>("daemon_fetch", {
        request: { method, path: pathOf(url), body: body ?? null },
      });
    } catch (e) {
      throw new TypeError(String(e));
    }
    const headers = res.contentType ? { "content-type": res.contentType } : undefined;
    return new Response(NULL_BODY_STATUS.has(res.status) ? null : res.body, {
      status: res.status,
      ...(headers ? { headers } : {}),
    });
  };
  return tauriFetch as typeof fetch;
}

type Listener = (ev: Event) => void;
type Out = { text: string } | { binary: number[] };

function toBytes(data: string | ArrayBufferLike | Blob | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && data instanceof SharedArrayBuffer)) {
    return new Uint8Array(data);
  }
  throw new TypeError("tauri daemon WebSocket: Blob payloads are not supported");
}

function makeEvent(type: string, init: Record<string, unknown> = {}): Event {
  const ev = new Event(type);
  for (const [k, v] of Object.entries(init)) Object.defineProperty(ev, k, { value: v, enumerable: true });
  return ev;
}

/**
 * A `WebSocket` class backed by `ws_open` / `ws_send` / `ws_close`. Implements what the daemon clients use:
 * readyState + constants, binaryType, protocol, send (string / bytes), close, on{open,message,close,error} and
 * addEventListener. Messages are dispatched in arrival order; sends are batched with one invoke in flight, so
 * keystrokes keep their order.
 */
export function createTauriWebSocket(ipc: TauriIpc = defaultIpc): typeof WebSocket {
  class TauriWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    readyState = 0;
    binaryType: BinaryType = "blob";
    protocol = "";
    readonly extensions = "";
    bufferedAmount = 0;
    onopen: Listener | null = null;
    onmessage: Listener | null = null;
    onerror: Listener | null = null;
    onclose: Listener | null = null;

    private id: number | undefined;
    private pending: Out[] = [];
    private flushing = false;
    /** `close()` was called; `ws_close` goes out after the frames queued before it. */
    private closeRequest: { code: number | null; reason: string | null } | undefined;
    private readonly decoder = new TextDecoder();

    constructor(url: string | URL, _protocols?: string | string[]) {
      super();
      this.url = String(url);
      const channel = ipc.channel((frame) => this.onFrame(frame));
      ipc.invoke<number>("ws_open", { path: pathOf(url), onEvent: channel }).then(
        (id) => {
          this.id = id;
          this.flush();
        },
        (e) => {
          this.fire("error", { message: String(e) });
          this.finish(ABNORMAL_CLOSURE, "");
        },
      );
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState === this.CONNECTING) {
        throw new DOMException("WebSocket is still in CONNECTING state", "InvalidStateError");
      }
      if (this.readyState !== this.OPEN) return; // browsers drop silently once closing
      this.pending.push(typeof data === "string" ? { text: data } : { binary: Array.from(toBytes(data)) });
      this.flush();
    }

    close(code?: number, reason?: string): void {
      if (this.readyState === this.CLOSING || this.readyState === this.CLOSED) return;
      this.readyState = this.CLOSING;
      this.closeRequest = { code: code ?? null, reason: reason ?? null };
      this.flush();
    }

    /** One invoke in flight at a time: queued frames go as one batch, then the close request. */
    private flush(): void {
      if (this.flushing || this.id === undefined) return;
      let op: Promise<unknown>;
      if (this.pending.length > 0) {
        op = ipc.invoke("ws_send", { id: this.id, frames: this.pending.splice(0) });
      } else if (this.closeRequest) {
        op = ipc.invoke("ws_close", { id: this.id, ...this.closeRequest });
        this.closeRequest = undefined;
      } else {
        return;
      }
      this.flushing = true;
      op.catch(() => {}) // a dead socket reports itself with a close frame
        .finally(() => {
          this.flushing = false;
          this.flush();
        });
    }

    private onFrame(frame: ArrayBuffer): void {
      const bytes = new Uint8Array(frame);
      const payload = bytes.subarray(1);
      switch (bytes[0]) {
        case FRAME.open:
          if (this.readyState !== this.CONNECTING) return;
          this.readyState = this.OPEN;
          this.protocol = this.decoder.decode(payload);
          this.fire("open");
          return;
        case FRAME.text:
          this.fire("message", { data: this.decoder.decode(payload) });
          return;
        case FRAME.binary: {
          const copy = payload.slice().buffer;
          this.fire("message", { data: this.binaryType === "arraybuffer" ? copy : new Blob([copy]) });
          return;
        }
        case FRAME.error:
          this.fire("error", { message: this.decoder.decode(payload) });
          return;
        case FRAME.close: {
          const code = payload.length >= 2 ? ((payload[0] ?? 0) << 8) | (payload[1] ?? 0) : ABNORMAL_CLOSURE;
          this.finish(code, this.decoder.decode(payload.subarray(2)));
          return;
        }
      }
    }

    private finish(code: number, reason: string): void {
      if (this.readyState === this.CLOSED) return;
      this.readyState = this.CLOSED;
      this.pending = [];
      this.fire("close", { code, reason, wasClean: code !== ABNORMAL_CLOSURE });
    }

    private fire(type: "open" | "message" | "error" | "close", init?: Record<string, unknown>): void {
      const ev = makeEvent(type, init);
      const handler = this[`on${type}`];
      handler?.call(this, ev);
      this.dispatchEvent(ev);
    }
  }
  return TauriWebSocket as unknown as typeof WebSocket;
}

/** Options for `LiveDaemonClient` / `WsPtyTransport` inside the Tauri app. */
export function tauriDaemonOptions(ipc: TauriIpc = defaultIpc): {
  baseUrl: string;
  fetch: typeof fetch;
  WebSocket: typeof WebSocket;
} {
  return { baseUrl: TAURI_DAEMON_BASE, fetch: createTauriFetch(ipc), WebSocket: createTauriWebSocket(ipc) };
}
