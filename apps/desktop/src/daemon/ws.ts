import type {
  CreateThreadRequest,
  DaemonEvent,
  DaemonState,
  ForkThreadRequest,
  NormalizedMessage,
  PermissionDecision,
  Thread,
} from "@/protocol/types";
import type { ConnectionState, DaemonClient, Unsubscribe } from "./client";

export interface WsDaemonClientOptions {
  /** e.g. `http://127.0.0.1:7777` (or the Tailscale IP). Never a public address (SPEC §0.9). */
  baseUrl: string;
  /** Bearer token required on every request (SPEC §4.7). */
  token: string;
}

const MAX_BACKOFF_MS = 15_000;
/** After this many consecutive failures the banner switches from "reconnecting" to "down". */
const DOWN_AFTER_ATTEMPTS = 3;

/**
 * Real daemon client: REST for commands, `WS /v1/events` for the stream.
 *
 * STUB — unused until the daemon (M2) lands. Wire format follows SPEC §4.7; verify against
 * packages/protocol once it exists. Browsers cannot set headers on a WebSocket, so the token
 * is sent as a `bearer.<token>` subprotocol; the daemon must accept that (or a `?token=` query).
 */
export class WsDaemonClient implements DaemonClient {
  private ws: WebSocket | undefined;
  private readonly listeners = new Set<(e: DaemonEvent) => void>();
  private readonly connListeners = new Set<(s: ConnectionState) => void>();
  private conn: ConnectionState = { status: "connecting", attempt: 0 };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly opts: WsDaemonClientOptions) {}

  // ── REST ────────────────────────────────────────────────────────────────────

  getState(): Promise<DaemonState> {
    return this.request<DaemonState>("GET", "/v1/state");
  }

  createThread(req: CreateThreadRequest): Promise<Thread> {
    return this.request<Thread>("POST", "/v1/threads", req);
  }

  fork(threadId: string, req: ForkThreadRequest = {}): Promise<Thread> {
    return this.request<Thread>("POST", `/v1/threads/${enc(threadId)}/fork`, req);
  }

  async prompt(threadId: string, text: string): Promise<void> {
    await this.request("POST", `/v1/threads/${enc(threadId)}/prompt`, { text });
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.request("DELETE", `/v1/threads/${enc(threadId)}`);
  }

  async resolvePermission(permissionId: string, decision: PermissionDecision): Promise<void> {
    await this.request("POST", `/v1/permissions/${enc(permissionId)}`, { decision });
  }

  getAgentTranscript(agentId: string): Promise<NormalizedMessage[]> {
    return this.request<NormalizedMessage[]>("GET", `/v1/agents/${enc(agentId)}/transcript`);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(new URL(path, this.opts.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  // ── Event stream ────────────────────────────────────────────────────────────

  subscribe(onEvent: (event: DaemonEvent) => void): Unsubscribe {
    this.listeners.add(onEvent);
    if (!this.ws && !this.closed) this.open();
    return () => {
      this.listeners.delete(onEvent);
      if (this.listeners.size === 0) this.close();
    };
  }

  connection(): ConnectionState {
    return this.conn;
  }

  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe {
    this.connListeners.add(listener);
    return () => this.connListeners.delete(listener);
  }

  reconnect(): void {
    clearTimeout(this.retryTimer);
    this.closed = false;
    this.ws?.close();
    this.ws = undefined;
    this.open();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
    this.ws = undefined;
  }

  private open(): void {
    const url = new URL("/v1/events", this.opts.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, [`bearer.${this.opts.token}`]);
    this.ws = ws;
    ws.onopen = () => this.setConnection({ status: "open", attempt: 0 });
    ws.onmessage = (msg) => {
      let event: DaemonEvent;
      try {
        event = JSON.parse(String(msg.data)) as DaemonEvent;
      } catch {
        return;
      }
      for (const l of this.listeners) l(event);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.closed) return;
      this.ws = undefined;
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    const attempt = this.conn.attempt + 1;
    const backoff = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
    this.setConnection({
      status: attempt >= DOWN_AFTER_ATTEMPTS ? "down" : "reconnecting",
      attempt,
      nextRetryAt: Date.now() + backoff,
      error: "event stream closed",
    });
    this.retryTimer = setTimeout(() => this.open(), backoff);
  }

  private setConnection(next: ConnectionState): void {
    this.conn = next;
    for (const l of this.connListeners) l(next);
  }
}

const enc = encodeURIComponent;
