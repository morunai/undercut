/**
 * HTTP + WebSocket server (Bun.serve) — SPEC §4.7.
 *
 * - One Bun.serve per bind address (127.0.0.1 [+ Tailscale IPv4]); every address must pass
 *   assertAllowedBindAddress, so 0.0.0.0 / :: / anything public is refused before listening.
 * - isAuthorized(req, token) runs before routing on EVERY request, incl. the WS upgrade and hook
 *   ingest; failures → 401 ErrorResponse { code: "unauthorized" }.
 * - Handlers only parse/validate and delegate to ThreadService / HookIngest / PermissionBroker.
 *
 * Authentication (constant-time compare against $CCX_HOME/token):
 * - HTTP: `Authorization: Bearer <token>` on every route. Tokens in query strings are ignored.
 * - WS /v1/events: the same header (native clients: Swift URLSessionWebSocketTask, Bun),
 *   or, for clients that cannot set upgrade headers (browser/webview `WebSocket`), the subprotocol
 *   offer `new WebSocket(url, ["ccx.v1", "ccx.bearer.<token>"])`. The server answers with
 *   `Sec-WebSocket-Protocol: ccx.v1`; the token is never echoed back (C12), so such clients must offer
 *   ccx.v1 as well.
 *   The subprotocol is honoured only on upgrade requests, never on plain HTTP.
 * - WS stream: first message is a `snapshot` event (or, with `?since=<seq>`, the buffered events
 *   after seq when the bus still has them), then every bus event as one JSON text frame. Control
 *   pings every 15 s; a client that falls 4 MiB behind is closed with 1013 and should reconnect
 *   with `?since=<last seq>`. Shutdown closes with 1001.
 *
 * Listener classes (ADR 0002 D1): 127.0.0.1 is `local`; the Tailscale address is `remote`. Hook ingest
 * (POST /v1/hooks, /v1/hooks/:event, /v1/statusline) exists on `local` only (404 on `remote`), and the WS bearer
 * subprotocol is honoured on `local` only. The PTY bridges (WS /v1/threads/:id/pty, /v1/lanes/:id/pty) are on
 * both (DECISIONS-2026-12-13 "PTY over Tailscale"), behind the same Host/Origin guards, whois check and token.
 *
 * Startup gate: with `ready`, every route but /v1/health answers 503 until it returns true, so start-up
 * recovery finishes before anything is served (hooks then fail safe).
 */
import { UPLOAD_MAX_BYTES } from "@ccx/protocol";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { systemClock } from "../clock";
import { assertAllowedBindAddress, LOOPBACK_V4 } from "../config/bind";
import type { PeerVerdict } from "../config/whois";
import { CcxError } from "../errors";
import type { Clock, EventBus, HookIngest, PermissionBroker, ThreadService, TranscriptTailer } from "../interfaces";
import { isPtyWsData, type PtyWsData, type PtyWsHandler } from "../pty/ws";
import { type AnyWsData, createFetchHandler, errorResponse, type HttpDeps, type LaneRoutes } from "./http";
import { DEFAULT_MAX_BODY_BYTES, warmValidators } from "./validate";
import { EventStream, WS_CLOSE, type WsData } from "./ws";

export { bearerFromHeader, bearerFromWsProtocol, constantTimeEqual, isAuthorized } from "./auth";
export {
  type AnyWsData,
  type Credential,
  createFetchHandler,
  type LaneRoutes,
  type ListenerClass,
  type PairingRoutes,
  STATUSLINE_PATH,
  THREAD_ID_HEADER,
} from "./http";
export { EventStream, parseSince, selectSubprotocol, WS_APP_PROTOCOL, WS_CLOSE } from "./ws";

export interface ServerOptions {
  /** Config.bindAddresses. Must be non-empty; each is checked with assertAllowedBindAddress. */
  hostnames: readonly string[];
  /** Config.port. 0 = ephemeral (tests); every address then shares the port the first one got. */
  port: number;
  token: string;
  bus: EventBus;
  threads: ThreadService;
  hooks?: HookIngest;
  permissions?: PermissionBroker;
  transcripts?: Pick<TranscriptTailer, "page" | "resolvePath">;
  /** WS /v1/threads/:id/pty and /v1/lanes/:id/pty (both listeners). */
  pty?: PtyWsHandler;
  /** ADR 0003: GET /v1/lanes, POST /v1/lanes/:id/shell, WS /v1/lanes/:id/pty. */
  lanes?: LaneRoutes;
  /** POST /v1/threads/:id/takeover (ElsewhereTracker.takeover). Absent → 501. */
  takeover?: HttpDeps["takeover"];
  /** Child terminals: /v1/threads/:id/terminals, /v1/terminals/:id[/pty]. Absent → 501. */
  terminals?: HttpDeps["terminals"];
  /** GET /v1/threads/:id/changes. Absent → 501. */
  changes?: HttpDeps["changes"];
  /** GET /v1/threads/:id/folder. Absent → 501. */
  threadFolder?: HttpDeps["threadFolder"];
  messages?: HttpDeps["messages"];
  models?: HttpDeps["models"];
  agents?: HttpDeps["agents"];
  handoffs?: HttpDeps["handoffs"];
  wall?: HttpDeps["wall"];
  /** C15: Tailscale whois check for the remote listener (see config/whois.ts). */
  peerCheck?: (ip: string) => Promise<PeerVerdict>;
  /** Startup gate: 503 on every route but /v1/health until it returns true. */
  ready?: () => boolean;
  clock?: Clock;
  version?: string;
  /** HealthResponse.build / capabilities. */
  build?: string;
  capabilities?: string[];
  /** GET /v1/health folderAccess, POST /v1/folder-access. */
  folderAccess?: HttpDeps["folderAccess"];
  fullDiskAccess?: HttpDeps["fullDiskAccess"];
  /** Pairing routes and device tokens (pairing/service.ts). */
  pairing?: HttpDeps["pairing"];
  /** Tool checks for health (install/prereqs.ts). */
  prerequisites?: HttpDeps["prerequisites"];
  jobs?: HttpDeps["jobs"];
  shells?: HttpDeps["shells"];
  /** Terminal history search and scrolling. */
  history?: HttpDeps["history"];
  /** GET/PUT /v1/settings/claude. */
  claudeSettings?: HttpDeps["claudeSettings"];
  /** GET /v1/usage, /v1/usage/limits. */
  usage?: HttpDeps["usage"];
  /** GET/PUT /v1/settings/outside-sessions. */
  outsideSessions?: HttpDeps["outsideSessions"];
  /** GET /v1/fs/*, POST /v1/uploads (files/service.ts). */
  files?: HttpDeps["files"];
  heartbeatMs?: number;
  maxBodyBytes?: number;
  /** Error sink; never receives the token or request headers. Default console.error. */
  log?: (message: string, err?: unknown) => void;
}

export interface RunningServer {
  /** `http://<host>:<port>` per bound address (loopback first). */
  readonly urls: string[];
  readonly port: number;
  readonly events: EventStream;
  /**
   * ADR 0002 C13/C24: switch to a new token. Every event stream and PTY socket is closed with 4401 (they were
   * authenticated with the old token); requests with the old token answer 401 from now on.
   */
  setToken(token: string): void;
  /** A paired device was revoked: close its event streams and terminals with 4401. */
  disconnectDevice(deviceId: string): void;
  /**
   * ADR 0002 C3: Tailscale came up late, changed address or went away. Replaces the non-loopback listener
   * (undefined = loopback only); connections on the old address are closed. A bind failure leaves loopback only.
   * Returns true when something changed.
   */
  setRemote(hostname: string | undefined): boolean;
  /** Close WS clients and stop listening. Idempotent. */
  stop(): Promise<void>;
}

export function startServer(opts: ServerOptions): RunningServer {
  if (opts.hostnames.length === 0) throw new CcxError("internal", "no bind addresses");
  for (const host of opts.hostnames) assertAllowedBindAddress(host);
  if (opts.token.length === 0) throw new CcxError("internal", "refusing to serve without a token");
  warmValidators();

  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? ((message: string, err?: unknown) => console.error(`[ccx server] ${message}`, err ?? ""));
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const events = new EventStream({
    bus: opts.bus,
    threads: opts.threads,
    ...(opts.hooks?.liveReplies ? { liveReplies: () => opts.hooks?.liveReplies?.() ?? [] } : {}),
    ...(opts.wall ? { hides: (agent, event) => opts.wall?.hides(agent, event) !== false } : {}),
    clock,
    heartbeatMs: opts.heartbeatMs,
    onError: (err) => log("event stream failed", err),
  });
  let currentToken = opts.token;
  const handlerFor = (hostname: string) =>
    createFetchHandler({
      token: () => currentToken,
      listener: hostname === LOOPBACK_V4 ? "local" : "remote",
      threads: opts.threads,
      hooks: opts.hooks,
      permissions: opts.permissions,
      transcripts: opts.transcripts,
      pty: opts.pty !== undefined,
      ...(opts.pty ? { sizeControl: opts.pty } : {}),
      ...(opts.lanes ? { lanes: opts.lanes } : {}),
      ...(opts.takeover ? { takeover: opts.takeover } : {}),
      ...(opts.terminals ? { terminals: opts.terminals } : {}),
      ...(opts.changes ? { changes: opts.changes } : {}),
      ...(opts.threadFolder ? { threadFolder: opts.threadFolder } : {}),
      ...(opts.messages ? { messages: opts.messages } : {}),
      ...(opts.models ? { models: opts.models } : {}),
      ...(opts.agents ? { agents: opts.agents } : {}),
      ...(opts.handoffs ? { handoffs: opts.handoffs } : {}),
      ...(opts.wall ? { wall: opts.wall } : {}),
      ...(opts.folderAccess ? { folderAccess: opts.folderAccess } : {}),
      ...(opts.fullDiskAccess ? { fullDiskAccess: opts.fullDiskAccess } : {}),
      ...(opts.pairing ? { pairing: opts.pairing } : {}),
      ...(opts.claudeSettings ? { claudeSettings: opts.claudeSettings } : {}),
      ...(opts.usage ? { usage: opts.usage } : {}),
      ...(opts.outsideSessions ? { outsideSessions: opts.outsideSessions } : {}),
      ...(opts.history ? { history: opts.history } : {}),
      ...(opts.files ? { files: opts.files } : {}),
      ...(opts.prerequisites ? { prerequisites: opts.prerequisites } : {}),
      ...(opts.jobs ? { jobs: opts.jobs } : {}),
      ...(opts.shells ? { shells: opts.shells } : {}),
      ...(opts.ready ? { ready: opts.ready } : {}),
      ...(opts.peerCheck && hostname !== LOOPBACK_V4 ? { peerCheck: opts.peerCheck } : {}),
      clock,
      health: {
        version: opts.version ?? "0.0.0",
        startedAt: clock.now(),
        ...(opts.build ? { build: opts.build } : {}),
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      },
      maxBodyBytes,
      log,
    });
  const websocket = combinedWebSocket(events.handler, opts.pty?.handler);

  let servers: Server<AnyWsData>[] = [];
  let port = opts.port;
  const bind = (hostname: string): Server<AnyWsData> => {
    assertAllowedBindAddress(hostname);
    const server: Server<AnyWsData> = Bun.serve<AnyWsData>({
      hostname,
      port,
      development: false,
      // Uploads stream past the JSON cap (files/service.ts stops them at UPLOAD_MAX_BYTES); JSON routes still read
      // at most maxBodyBytes (readJson), and nothing is read before authentication.
      maxRequestBodySize: Math.max(maxBodyBytes, UPLOAD_MAX_BYTES),
      fetch: handlerFor(hostname),
      websocket,
      error(err) {
        log("unhandled request error", err);
        return errorResponse(new CcxError("internal", "internal error"));
      },
    });
    // Defence in depth: Bun must report the exact address we asked for.
    if (server.hostname !== hostname) {
      server.stop(true);
      throw new CcxError("internal", `bound ${server.hostname} instead of ${hostname}`);
    }
    return server;
  };
  try {
    for (const hostname of opts.hostnames) {
      const server = bind(hostname);
      servers.push(server);
      port = server.port as number;
    }
  } catch (err) {
    events.closeAll();
    for (const s of servers) s.stop(true);
    throw err;
  }

  let stopped = false;
  return {
    get urls() {
      return servers.map((s) => `http://${s.hostname}:${s.port}`);
    },
    port,
    events,
    setRemote(hostname: string | undefined): boolean {
      if (stopped) return false;
      const current = servers.find((s) => s.hostname !== LOOPBACK_V4);
      if ((current?.hostname ?? undefined) === hostname) return false;
      if (current) {
        // Connections of the old address (incl. its websockets) end with it (C3).
        servers = servers.filter((s) => s !== current);
        current.stop(true);
        log(`stopped listening on ${current.hostname}:${port}`);
      }
      if (hostname !== undefined) {
        try {
          servers.push(bind(hostname));
          log(`listening on ${hostname}:${port}`);
        } catch (err) {
          log(`cannot listen on ${hostname}:${port}; loopback only`, err);
        }
      }
      return true;
    },
    setToken(token: string) {
      if (token.length === 0) throw new CcxError("internal", "refusing an empty token");
      if (token === currentToken) return;
      currentToken = token;
      events.disconnectAll(WS_CLOSE.revoked, "token rotated");
      opts.pty?.disconnectAll(WS_CLOSE.revoked, "token rotated");
    },
    disconnectDevice(deviceId: string) {
      events.disconnectDevice(deviceId);
      opts.pty?.disconnectDevice(deviceId, WS_CLOSE.revoked, "device revoked");
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      events.closeAll();
      await opts.pty?.closeAll().catch((err) => log("closing terminals failed", err));
      await Promise.all(servers.map((s) => s.stop(true)));
    },
  };
}

/** One Bun.serve has one websocket handler: dispatch PTY sockets (data.kind === "pty") and event streams. */
export function combinedWebSocket(
  events: WebSocketHandler<WsData>,
  pty: WebSocketHandler<PtyWsData> | undefined,
): WebSocketHandler<AnyWsData> {
  const pick = (ws: ServerWebSocket<AnyWsData>) =>
    isPtyWsData(ws.data)
      ? { h: pty as WebSocketHandler<PtyWsData>, ws: ws as ServerWebSocket<PtyWsData> }
      : { h: events, ws: ws as ServerWebSocket<WsData> };
  return {
    // The larger of the two limits; EventStream closes a lagging events client itself (1013).
    backpressureLimit: Math.max(events.backpressureLimit ?? 0, pty?.backpressureLimit ?? 0) || undefined,
    closeOnBackpressureLimit: true,
    // Offered to every client, but only sockets from another device are sent compressed (`remote`).
    perMessageDeflate: true,
    idleTimeout: Math.max(events.idleTimeout ?? 60, pty?.idleTimeout ?? 0),
    sendPings: true,
    open(ws) {
      const { h, ws: w } = pick(ws);
      (h.open as ((ws: ServerWebSocket<unknown>) => void) | undefined)?.(w as ServerWebSocket<unknown>);
    },
    message(ws, msg) {
      const { h, ws: w } = pick(ws);
      (h.message as (ws: ServerWebSocket<unknown>, m: string | Buffer) => void)(w as ServerWebSocket<unknown>, msg);
    },
    // Only terminals wait for it (pty/ws.ts); a lagging event stream is closed instead.
    drain(ws) {
      if (isPtyWsData(ws.data)) pty?.drain?.(ws as ServerWebSocket<PtyWsData>);
    },
    close(ws, code, reason) {
      const { h, ws: w } = pick(ws);
      (h.close as ((ws: ServerWebSocket<unknown>, c: number, r: string) => void) | undefined)?.(
        w as ServerWebSocket<unknown>,
        code,
        reason,
      );
    },
  };
}
