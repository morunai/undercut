import { PTY_PARAMS, type PtyClientMessage, type PtyServerMessage, routePath } from "@ccx/protocol";
import { WS_PROTOCOL } from "@/daemon/live";
import { isLaneId } from "@/lib/lanes";
import type { TerminalSession, TerminalSize, TerminalStatus, TerminalTransport } from "./transport";

export interface WsPtyTransportOptions {
  /** Default: the page origin (proxied to the daemon by the dev/preview server, see daemon-proxy.ts). */
  baseUrl?: string;
  WebSocket?: typeof WebSocket;
}

/**
 * `WS /v1/threads/:id/pty`, or `WS /v1/lanes/:id/pty` when the pane starts on a lane shell (ADR 0003): binary frames
 * carry raw terminal bytes both ways, text frames carry `PtyClientMessage` (resize, select) and `PtyServerMessage`
 * (ready, selected, exit, error). `select` takes a thread id or a lane id on either route.
 */
export class WsPtyTransport implements TerminalTransport {
  private readonly base: string;
  private readonly WS: typeof WebSocket;

  constructor(opts: WsPtyTransportOptions = {}) {
    this.base = opts.baseUrl ?? globalThis.location?.origin ?? "http://localhost";
    this.WS = opts.WebSocket ?? globalThis.WebSocket;
  }

  attach(threadId: string, size: TerminalSize): TerminalSession {
    const url = new URL(routePath(isLaneId(threadId) ? "lanePty" : "pty", { id: threadId }), this.base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set(PTY_PARAMS.cols, String(size.cols));
    url.searchParams.set(PTY_PARAMS.rows, String(size.rows));

    const ws = new this.WS(url, [WS_PROTOCOL]);
    ws.binaryType = "arraybuffer";
    const data = new Set<(b: Uint8Array) => void>();
    const status = new Set<(s: TerminalStatus) => void>();
    const encoder = new TextEncoder();
    /** Frames written before the socket opened. */
    const queue: Array<string | Uint8Array<ArrayBuffer>> = [];
    let last: TerminalStatus = { state: "attaching" };
    let disposed = false;

    const emit = (s: TerminalStatus) => {
      last = s;
      for (const l of status) l(s);
    };
    const send = (frame: string | Uint8Array<ArrayBuffer>) => {
      if (ws.readyState === ws.OPEN) ws.send(frame);
      else if (ws.readyState === ws.CONNECTING) queue.push(frame);
    };
    const control = (msg: PtyClientMessage) => send(JSON.stringify(msg));

    ws.onopen = () => {
      for (const f of queue.splice(0)) ws.send(f);
    };
    ws.onmessage = (msg) => {
      if (typeof msg.data !== "string") {
        const bytes = new Uint8Array(msg.data as ArrayBuffer);
        for (const l of data) l(bytes);
        return;
      }
      let m: PtyServerMessage;
      try {
        m = JSON.parse(msg.data) as PtyServerMessage;
      } catch {
        return;
      }
      if (m.type === "ready" || m.type === "selected") emit({ state: "ready", threadId: m.threadId ?? threadId });
      else if (m.type === "exit") emit({ state: "exited", ...(m.code !== undefined ? { code: m.code } : {}) });
      else if (m.type === "error") emit({ state: "detached", ...(m.message ? { message: m.message } : {}) });
    };
    ws.onclose = () => {
      if (!disposed && last.state !== "exited") emit({ state: "detached", message: "PTY bridge closed" });
    };

    return {
      onData(listener) {
        data.add(listener);
        return () => data.delete(listener);
      },
      onStatus(listener) {
        status.add(listener);
        listener(last);
        return () => status.delete(listener);
      },
      write: (input) => send(encoder.encode(input)),
      resize: ({ cols, rows }) => control({ type: "resize", cols, rows }),
      select: (id) => {
        emit({ state: "attaching" });
        control({ type: "select", threadId: id });
      },
      dispose() {
        disposed = true;
        data.clear();
        status.clear();
        ws.close(1000);
      },
    };
  }
}
