import { createHash, timingSafeEqual } from "node:crypto";
import { AUTH_SCHEME, WS_BEARER_PROTOCOL_PREFIX } from "@ccx/protocol";

/**
 * Constant-time string comparison. Both sides are hashed first so neither the length nor the
 * position of the first mismatching byte leaks through timing.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** Token from `Authorization: Bearer <token>`, or undefined. */
export function bearerFromHeader(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^(\S+)\s+(\S+)\s*$/.exec(header);
  if (!match || match[1]?.toLowerCase() !== AUTH_SCHEME.toLowerCase()) return undefined;
  return match[2];
}

/** Token from a `Sec-WebSocket-Protocol: ccx.bearer.<token>[, other]` offer, or undefined. */
export function bearerFromWsProtocol(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  for (const proto of header.split(",")) {
    const p = proto.trim();
    if (p.startsWith(WS_BEARER_PROTOCOL_PREFIX)) return p.slice(WS_BEARER_PROTOCOL_PREFIX.length);
  }
  return undefined;
}

/**
 * Gate for every route, including WS upgrade and hook ingest. Accepts the Authorization header;
 * for WebSocket upgrades also the bearer subprotocol, unless `wsProtocol` is false (remote listener, 0002 D10). Never reads tokens from the query string.
 */
export function isAuthorized(req: Request, token: string, opts: { wsProtocol?: boolean } = {}): boolean {
  const presented =
    bearerFromHeader(req.headers.get("authorization")) ??
    (opts.wsProtocol !== false && req.headers.get("upgrade")?.toLowerCase() === "websocket"
      ? bearerFromWsProtocol(req.headers.get("sec-websocket-protocol"))
      : undefined);
  return presented !== undefined && token.length > 0 && constantTimeEqual(presented, token);
}
