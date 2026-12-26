import { type Event, type EventPayload, type SnapshotEvent, WS_BEARER_PROTOCOL_PREFIX } from "@ccx/protocol";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { BusEvent, Clock, EventBus, ThreadService, Unsubscribe } from "../interfaces";

/**
 * Subprotocol the server selects when a client offers it. Browser-style clients authenticate with
 * `new WebSocket(url, ["ccx.v1", "ccx.bearer.<token>"])`: offering `ccx.v1` lets the server answer
 * with it instead of echoing the bearer protocol (and thus the token) back in the response header.
 */
export const WS_APP_PROTOCOL = "ccx.v1";

/** Close codes. */
export const WS_CLOSE = {
  /** An agent's own stream, and a thread of another agent began (threads/agent-wall.ts). It would be refused now. */
  policy: 1008,
  /** Client fell too far behind; reconnect with ?since=<last seq> (or take a fresh snapshot). */
  lagging: 1013,
  serverError: 1011,
  shutdown: 1001,
  /** ADR 0002 C13: the token was rotated; reconnect with the new one. */
  revoked: 4401,
} as const;

/** Per-connection data attached at upgrade time. */
export interface WsData {
  /** Replay events after this seq instead of sending a snapshot (if the bus still has them). */
  since?: number;
  unsubscribe?: Unsubscribe;
  /** Set when the client authenticated with a paired device's token (revocation closes it). */
  deviceId?: string;
  /** Opened by an agent's own tools: it ends with the first event that `hides` keeps from it. */
  agent?: string;
  /** Came in on the Tailscale listener: messages go out compressed when the client offers it. */
  remote?: boolean;
  /** The transcripts the client shows (`watchKey`), once it has said so; undefined: it gets everything. */
  watch?: Set<string>;
}

export interface EventStreamOptions {
  bus: EventBus;
  threads: Pick<ThreadService, "snapshot">;
  /** The replies being written, whole as far as they were sent (HookIngest.liveReplies). */
  liveReplies?: () => EventPayload<"transcript.partial">[];
  /** What an agent may not hear of (AgentWall.hides). Absent: nothing is kept from it. */
  hides?: (agent: string, event: Event) => boolean;
  clock: Clock;
  /** Control-frame ping interval (ms). Default 15 000. 0 disables. */
  heartbeatMs?: number;
  /** Bytes buffered per socket before it is closed as lagging. Default 4 MiB. */
  backpressureLimit?: number;
  onError?: (err: unknown) => void;
}

/**
 * WS /v1/events fan-out. On open: replay `since` (if still buffered) or send a `snapshot` event
 * first, then every bus event in seq order. The snapshot and the subscription happen in the same
 * synchronous tick, and the bus delivers synchronously, so no event can fall between them.
 */
export class EventStream {
  private readonly sockets = new Set<ServerWebSocket<WsData>>();
  /** One bus subscription for every socket: each event is serialised once, not once per client (perf). */
  private unsubscribeBus: Unsubscribe | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  readonly handler: WebSocketHandler<WsData>;

  constructor(private readonly opts: EventStreamOptions) {
    const backpressureLimit = opts.backpressureLimit ?? 4 * 1024 * 1024;
    this.handler = {
      backpressureLimit,
      closeOnBackpressureLimit: true,
      // Bun closes sockets that stay silent this long; our pings keep healthy clients alive.
      idleTimeout: 60,
      sendPings: true,
      open: (ws) => this.open(ws),
      message: (ws, message) => {
        // All a client can say is which transcripts it shows; anything else is ignored.
        const watch = parseWatch(message);
        if (watch) ws.data.watch = watch;
      },
      close: (ws) => this.close(ws),
    };
    const every = opts.heartbeatMs ?? 15_000;
    if (every > 0) {
      this.heartbeat = setInterval(() => this.ping(), every);
      this.heartbeat.unref?.();
    }
  }

  get connections(): number {
    return this.sockets.size;
  }

  /** Close every client but paired devices, whose own keys still count, and keep serving (token rotation, C13). */
  disconnectAll(code: number, reason: string): void {
    for (const ws of [...this.sockets]) {
      if (ws.data.deviceId !== undefined) continue;
      this.close(ws);
      ws.close(code, reason);
    }
  }

  /** Close the clients of one paired device (revoked) with 4401. */
  disconnectDevice(deviceId: string): void {
    for (const ws of [...this.sockets]) {
      if (ws.data.deviceId !== deviceId) continue;
      this.close(ws);
      ws.close(WS_CLOSE.revoked, "device revoked");
    }
  }

  /** Close every client (daemon shutdown) and stop the heartbeat. */
  closeAll(code: number = WS_CLOSE.shutdown, reason = "daemon shutting down"): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const ws of [...this.sockets]) {
      this.close(ws);
      ws.close(code, reason);
    }
  }

  private open(ws: ServerWebSocket<WsData>): void {
    const { bus } = this.opts;
    try {
      const replay = ws.data.since === undefined ? undefined : bus.since(ws.data.since);
      if (replay) {
        for (const event of replay) if (forClient(event, ws.data) && !this.send(ws, event)) return;
      } else {
        const snapshot: SnapshotEvent = {
          type: "snapshot",
          seq: bus.lastSeq,
          ts: this.opts.clock.now(),
          payload: { state: this.opts.threads.snapshot() },
        };
        if (!this.send(ws, snapshot)) return;
      }
      // A reply being written, whole so far, to this client only: the parts before it connected are not replayed (unless
      // from part 0). Its next part follows on the bus.
      for (const payload of this.opts.liveReplies?.() ?? []) {
        const { threadId, messageId } = payload;
        const replayed = (e: Event) =>
          e.type === "transcript.partial" &&
          e.payload.threadId === threadId &&
          e.payload.messageId === messageId &&
          e.payload.part === 0;
        if (replay?.some(replayed)) continue;
        const event: Event = {
          type: "transcript.partial",
          seq: bus.lastSeq,
          ts: this.opts.clock.now(),
          threadId,
          payload,
        };
        if (!this.send(ws, event)) return;
      }
      this.sockets.add(ws);
      ws.data.unsubscribe = () => this.sockets.delete(ws);
      this.unsubscribeBus ??= bus.subscribe((event: BusEvent) => this.broadcast(event));
    } catch (err) {
      this.opts.onError?.(err);
      ws.close(WS_CLOSE.serverError, "snapshot failed");
    }
  }

  private close(ws: ServerWebSocket<WsData>): void {
    ws.data.unsubscribe?.();
    ws.data.unsubscribe = undefined;
    this.sockets.delete(ws);
    if (this.sockets.size === 0) {
      this.unsubscribeBus?.();
      this.unsubscribeBus = undefined;
    }
  }

  private broadcast(event: Event): void {
    if (this.sockets.size === 0) return;
    const text = JSON.stringify(event);
    let brief: string | undefined;
    for (const ws of [...this.sockets]) {
      if (!forClient(event, ws.data)) continue;
      if (ws.data.agent !== undefined && this.opts.hides?.(ws.data.agent, event)) {
        this.close(ws);
        ws.close(WS_CLOSE.policy, "there are threads of another agent now");
        continue;
      }
      if (event.type === "transcript.appended" && ws.data.watch && !ws.data.watch.has(watchKey(event.payload))) {
        brief ??= JSON.stringify(withoutWork(event));
        this.sendText(ws, brief);
      } else this.sendText(ws, text);
    }
  }

  /** false when the socket dropped the message; it is then closed so the client re-syncs. */
  private send(ws: ServerWebSocket<WsData>, event: Event): boolean {
    return this.sendText(ws, JSON.stringify(event));
  }

  private sendText(ws: ServerWebSocket<WsData>, text: string): boolean {
    const status = ws.send(text, ws.data.remote === true);
    if (status === 0) {
      this.close(ws);
      ws.close(WS_CLOSE.lagging, "lagging; reconnect with since");
      return false;
    }
    return true;
  }

  private ping(): void {
    for (const ws of this.sockets) ws.ping();
  }
}

const watchKey = (t: { threadId: string; agentId?: string }) => `${t.threadId}/${t.agentId ?? ""}`;

/** Pairing is this Mac's own business: a paired device hears of no claim, and of no revocation but its own. */
function forClient(event: Event, data: WsData): boolean {
  if (data.deviceId === undefined) return true;
  if (event.type === "pairing.requested" || event.type === "pairing.resolved") return false;
  return event.type !== "device.revoked" || event.payload.deviceId === data.deviceId;
}

/** Most transcripts one client can show at a time. */
const MAX_WATCHED = 64;

/** `{"watch":[{"threadId":"…","agentId":"…"}]}`; undefined for anything else. */
export function parseWatch(message: string | Buffer): Set<string> | undefined {
  if (typeof message !== "string" || message.length > 32_768) return undefined;
  try {
    const list = (JSON.parse(message) as { watch?: unknown } | null)?.watch;
    if (!Array.isArray(list) || list.length > MAX_WATCHED) return undefined;
    const keys = new Set<string>();
    for (const t of list as { threadId?: unknown; agentId?: unknown }[]) {
      if (typeof t?.threadId !== "string" || (t.agentId != null && typeof t.agentId !== "string")) return undefined;
      keys.add(watchKey({ threadId: t.threadId, agentId: t.agentId ?? undefined }));
    }
    return keys;
  } catch {
    return undefined;
  }
}

/**
 * A transcript nobody looks at: that something came, and what was said (it ends a live reply), but no tool calls and
 * results. They are most of the bytes, and are fetched when the transcript is opened.
 */
function withoutWork(event: Extract<Event, { type: "transcript.appended" }>): Event {
  const messages = event.payload.messages.filter((m) => m.kind === "user" || m.kind === "assistant_text");
  return { ...event, payload: { ...event.payload, messages, omitted: true } };
}

/** Parse `?since=<seq>`: a non-negative safe integer, else undefined (→ snapshot). */
export function parseSince(raw: string | null): number | undefined {
  if (raw === null || !/^\d{1,15}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Response `Sec-WebSocket-Protocol`: `ccx.v1` if offered; otherwise the first offer that is not a bearer token.
 * The token is never echoed back (ADR 0002 C12): a client offering only `ccx.bearer.<token>` gets no protocol
 * header, and handshake-strict clients (browsers) then fail; they must offer `ccx.v1` too.
 */
export function selectSubprotocol(offered: string | null): string | undefined {
  if (!offered) return undefined;
  const list = offered
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "" && !p.startsWith(WS_BEARER_PROTOCOL_PREFIX));
  if (list.includes(WS_APP_PROTOCOL)) return WS_APP_PROTOCOL;
  return list[0];
}
