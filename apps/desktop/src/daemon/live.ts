import {
  type CreateProjectRequest,
  type CreateProjectResponse,
  type CreateThreadRequest,
  type CreateThreadResponse,
  DELETE_FORCE_PARAM,
  type DeleteThreadResponse,
  type ErrorResponse,
  type Event,
  type ForkThreadRequest,
  type ForkThreadResponse,
  type LaneShellResponse,
  type PermissionDecision,
  type PermissionDecisionRequest,
  type PermissionDecisionResponse,
  type PermissionRequest,
  type Project,
  type PromptRequest,
  type PromptResponse,
  ROUTES,
  type RouteName,
  routePath,
  type StateSnapshot,
  type Thread,
  TRANSCRIPT_PARAMS,
  type TranscriptPage,
  type UpdateThreadRequest,
  type UpdateThreadResponse,
  WS_SINCE_PARAM,
} from "@ccx/protocol";
import { TIMING } from "@/styles/status";
import type { ConnectionState, DaemonClient, DaemonState, TranscriptQuery, Unsubscribe } from "./client";

/** Subprotocol offered on every WS; the daemon echoes only this (ADR 0002 D10). Never a token. */
export const WS_PROTOCOL = "ccx.v1";

export interface LiveDaemonClientOptions {
  /**
   * Origin the requests go to. Default: the page's own origin, where the dev/preview server proxies `/v1` to the
   * daemon and adds the bearer token (daemon-proxy.ts). The webview never holds the token (ADR 0002 D10.1, D11).
   */
  baseUrl?: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  now?: () => number;
}

const MAX_BACKOFF_MS = 15_000;

export class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DaemonHttpError";
  }
}

/**
 * Real daemon client: REST for commands, `WS /v1/events` for the stream (resumed with `?since=<seq>` after a
 * drop; a fresh connection starts with a `snapshot` event). Escalates "reconnecting" to "down" after
 * `timing.reconnect-escalate` (patterns §14).
 */
export class LiveDaemonClient implements DaemonClient {
  readonly kind = "live" as const;
  private ws: WebSocket | undefined;
  private readonly listeners = new Set<(e: Event) => void>();
  private readonly connListeners = new Set<(s: ConnectionState) => void>();
  private conn: ConnectionState = { status: "connecting", attempt: 0 };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private lastSeq = 0;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WS: typeof WebSocket;
  private readonly now: () => number;

  constructor(opts: LiveDaemonClientOptions = {}) {
    this.base = opts.baseUrl ?? globalThis.location?.origin ?? "http://localhost";
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.WS = opts.WebSocket ?? globalThis.WebSocket;
    this.now = opts.now ?? Date.now;
  }

  // ── REST ────────────────────────────────────────────────────────────────────

  async getState(): Promise<DaemonState> {
    const state = await this.request<StateSnapshot>("state");
    this.lastSeq = Math.max(this.lastSeq, state.seq);
    return state;
  }

  async createProject(req: CreateProjectRequest): Promise<Project> {
    return (await this.request<CreateProjectResponse>("createProject", {}, req)).project;
  }

  openLaneShell(laneId: string): Promise<LaneShellResponse> {
    return this.request<LaneShellResponse>("laneShell", { id: laneId });
  }

  async createThread(req: CreateThreadRequest): Promise<Thread> {
    return (await this.request<CreateThreadResponse>("createThread", {}, req)).thread;
  }

  async fork(threadId: string, req: ForkThreadRequest = {}): Promise<Thread> {
    return (await this.request<ForkThreadResponse>("fork", { id: threadId }, req)).thread;
  }

  async updateThread(threadId: string, req: UpdateThreadRequest): Promise<Thread> {
    return (await this.request<UpdateThreadResponse>("updateThread", { id: threadId }, req)).thread;
  }

  async openThread(threadId: string): Promise<void> {
    await this.request("openThread", { id: threadId });
  }

  async trustThread(threadId: string): Promise<void> {
    await this.request("trustThread", { id: threadId });
  }

  async adoptThread(threadId: string, force = false): Promise<void> {
    await this.request("adoptThread", { id: threadId }, undefined, force ? { force: "true" } : undefined);
  }

  prompt(threadId: string, req: PromptRequest): Promise<PromptResponse> {
    return this.request<PromptResponse>("prompt", { id: threadId }, req);
  }

  deleteThread(threadId: string, opts: { force?: boolean } = {}): Promise<DeleteThreadResponse> {
    const query = opts.force ? { [DELETE_FORCE_PARAM]: "true" } : undefined;
    return this.request<DeleteThreadResponse>("deleteThread", { id: threadId }, undefined, query);
  }

  async decidePermission(
    p: PermissionRequest,
    decision: PermissionDecision,
    message?: string,
  ): Promise<PermissionRequest> {
    const body: PermissionDecisionRequest = {
      decision,
      threadId: p.threadId,
      inputDigest: p.inputDigest,
      ...(message ? { message } : {}),
    };
    return (await this.request<PermissionDecisionResponse>("decidePermission", { id: p.id }, body)).permission;
  }

  getTranscript(threadId: string, q: TranscriptQuery = {}): Promise<TranscriptPage> {
    const query: Record<string, string> = {};
    if (q.agentId) query[TRANSCRIPT_PARAMS.agentId] = q.agentId;
    if (q.sessionId) query[TRANSCRIPT_PARAMS.sessionId] = q.sessionId;
    if (q.cursor) query[TRANSCRIPT_PARAMS.cursor] = q.cursor;
    if (q.limit) query[TRANSCRIPT_PARAMS.limit] = String(q.limit);
    return this.request<TranscriptPage>("transcript", { id: threadId }, undefined, query);
  }

  private async request<T>(
    route: RouteName,
    params: Record<string, string> = {},
    body?: unknown,
    query?: Record<string, string>,
  ): Promise<T> {
    const { method } = ROUTES[route];
    const url = new URL(routePath(route, params), this.base);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => undefined)) as ErrorResponse | undefined;
      throw new DaemonHttpError(
        res.status,
        err?.error.code ?? "internal",
        err?.error.message ?? `${method} ${url.pathname} → ${res.status}`,
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  // ── Event stream ────────────────────────────────────────────────────────────

  subscribe(onEvent: (event: Event) => void): Unsubscribe {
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
    const old = this.ws;
    this.ws = undefined;
    old?.close();
    this.open();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
    this.ws = undefined;
  }

  private open(): void {
    const url = new URL(ROUTES.events.path, this.base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.lastSeq > 0) url.searchParams.set(WS_SINCE_PARAM, String(this.lastSeq));
    const ws = new this.WS(url, [WS_PROTOCOL]);
    this.ws = ws;
    ws.onopen = () => this.setConnection({ status: "open", attempt: 0 });
    ws.onmessage = (msg) => {
      let event: Event;
      try {
        event = JSON.parse(String(msg.data)) as Event;
      } catch {
        return;
      }
      this.lastSeq = event.type === "snapshot" ? event.payload.state.seq : Math.max(this.lastSeq, event.seq);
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
    const since = this.conn.since ?? this.now();
    const backoff = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
    const escalated = this.now() - since >= TIMING.reconnectEscalate;
    this.setConnection({
      status: escalated ? "down" : "reconnecting",
      attempt,
      since,
      nextRetryAt: this.now() + backoff,
      error: "event stream closed",
    });
    this.retryTimer = setTimeout(() => this.open(), backoff);
  }

  private setConnection(next: ConnectionState): void {
    this.conn = next;
    for (const l of this.connListeners) l(next);
  }
}
