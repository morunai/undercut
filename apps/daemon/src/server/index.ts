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
 * - WS /v1/events: the same header (native clients: Swift URLSessionWebSocketTask, Bun, Tauri/Rust),
 *   or, for clients that cannot set upgrade headers (browser/webview `WebSocket`), the subprotocol
 *   offer `new WebSocket(url, ["ccx.v1", "ccx.bearer.<token>"])`. The server answers with
 *   `Sec-WebSocket-Protocol: ccx.v1`, so the token is not echoed back; a client offering only the
 *   bearer protocol gets it echoed (handshakes require a selected offer) — prefer offering ccx.v1.
 *   The subprotocol is honoured only on upgrade requests, never on plain HTTP.
 * - WS stream: first message is a `snapshot` event (or, with `?since=<seq>`, the buffered events
 *   after seq when the bus still has them), then every bus event as one JSON text frame. Control
 *   pings every 15 s; a client that falls 4 MiB behind is closed with 1013 and should reconnect
 *   with `?since=<last seq>`. Shutdown closes with 1001.
 *
 * Hook ingest: POST /v1/hooks with a HookIngestRequest, or the raw-stdin shortcuts
 * POST /v1/hooks/<HookEventName> and POST /v1/statusline with header `X-Ccx-Thread-Id`
 * (= CCX_THREAD_ID). A thread id is required (body or header; they must agree).
 * Bodies must be application/json (or no content-type) and at most 4 MiB.
 */
import type { Server } from "bun";
import { systemClock } from "../clock";
import { assertAllowedBindAddress } from "../config/bind";
import { CcxError } from "../errors";
import type { Clock, EventBus, HookIngest, PermissionBroker, ThreadService } from "../interfaces";
import { createFetchHandler, errorResponse } from "./http";
import { DEFAULT_MAX_BODY_BYTES, warmValidators } from "./validate";
import { EventStream, type WsData } from "./ws";

export { bearerFromHeader, bearerFromWsProtocol, constantTimeEqual, isAuthorized } from "./auth";
export { createFetchHandler, STATUSLINE_PATH, THREAD_ID_HEADER } from "./http";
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
  clock?: Clock;
  version?: string;
  heartbeatMs?: number;
  maxBodyBytes?: number;
  /** Error sink; never receives the token or request headers. Default console.error. */
  log?: (message: string, err?: unknown) => void;
}

export interface RunningServer {
  /** `http://<host>:<port>` per bound address, in hostnames order. */
  readonly urls: string[];
  readonly port: number;
  readonly events: EventStream;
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
    clock,
    heartbeatMs: opts.heartbeatMs,
    onError: (err) => log("event stream failed", err),
  });
  const fetch = createFetchHandler({
    token: opts.token,
    threads: opts.threads,
    hooks: opts.hooks,
    permissions: opts.permissions,
    health: { version: opts.version ?? "0.0.0", startedAt: clock.now() },
    maxBodyBytes,
    log,
  });

  const servers: Server<WsData>[] = [];
  let port = opts.port;
  try {
    for (const hostname of opts.hostnames) {
      const server: Server<WsData> = Bun.serve<WsData>({
        hostname,
        port,
        development: false,
        maxRequestBodySize: maxBodyBytes,
        fetch,
        websocket: events.handler,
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
    urls: servers.map((s) => `http://${s.hostname}:${s.port}`),
    port,
    events,
    async stop() {
      if (stopped) return;
      stopped = true;
      events.closeAll();
      await Promise.all(servers.map((s) => s.stop(true)));
    },
  };
}
