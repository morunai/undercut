/**
 * The connection to a thread's `codex app-server` (codex/launch.ts): JSON messages in a WebSocket on its unix socket.
 *
 * What the server sends without being asked goes to `onMessage` in order. Requests it has (an approval, a question) go
 * to every client, and the first answer counts: one that is not answered here stays with the terminal.
 */
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A notification, or with an `id` a request of the server's. */
export interface ServerMessage {
  method: string;
  id?: number | string;
  params: Record<string, unknown>;
}

/** The server said no: nothing was done. */
export class RpcRefused extends Error {}
/** No answer came: it may have been done all the same. */
export class RpcLost extends Error {}

/** Of the socket address (104 bytes on macOS), and what Bun would put into a URL as something else. */
const PLAIN_PATH = /^[\w./-]{1,100}$/;

export class CodexRpc {
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private constructor(private readonly ws: WebSocket) {}

  /** Rejects when nobody listens there. `onClose` is called once, not after close(). */
  static async connect(
    socket: string,
    on: { message: (m: ServerMessage) => void; close: () => void },
  ): Promise<CodexRpc> {
    const dir = PLAIN_PATH.test(socket) ? undefined : mkdtempSync(join(tmpdir(), "ccx-"));
    try {
      const path = dir ? join(dir, "s") : socket;
      if (dir) symlinkSync(socket, path);
      const ws = new WebSocket(`ws+unix://${path}`);
      const rpc = new CodexRpc(ws);
      ws.onmessage = (e) => rpc.take(String(e.data), on.message);
      await new Promise<void>((resolve, reject) => {
        const no = () => reject(new RpcLost("Codex does not answer on its socket"));
        const timer = setTimeout(() => {
          ws.close();
          no();
        }, 10_000);
        ws.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        ws.onclose = () => {
          clearTimeout(timer);
          no();
        };
      });
      ws.onclose = () => {
        rpc.drop();
        on.close();
      };
      return rpc;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The result, unchecked: read only what is needed and expect it to be missing. */
  call<T = Record<string, unknown>>(method: string, params: object, timeoutMs = 10_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new RpcLost(`Codex did not answer ${method}`));
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
      if (!this.send({ id, method, params })) this.drop();
    });
  }

  /** The user's answer to a request of the server's. */
  answer(id: number | string, result: object): void {
    this.send({ id, result });
  }

  notify(method: string): void {
    this.send({ method });
  }

  close(): void {
    this.ws.onclose = null;
    this.ws.close();
    this.drop();
  }

  private send(message: object): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  private take(raw: string, onMessage: (m: ServerMessage) => void): void {
    let m: { id?: number; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof m.method === "string") {
      onMessage({
        method: m.method,
        params: (m.params ?? {}) as Record<string, unknown>,
        ...(m.id !== undefined ? { id: m.id } : {}),
      });
      return;
    }
    const call = this.waiting.get(m.id as number);
    if (!call) return;
    this.waiting.delete(m.id as number);
    clearTimeout(call.timer);
    if (m.error) call.reject(new RpcRefused(String(m.error.message ?? "Codex refused")));
    else call.resolve(m.result ?? {});
  }

  /** The connection is gone, and with it every answer. */
  private drop(): void {
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(new RpcLost("the connection to Codex ended"));
    }
    this.waiting.clear();
  }
}
