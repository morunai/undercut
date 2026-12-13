/**
 * Request guards that run before authentication (ADR 0002 D8, D9, D10; C6, C11, C14).
 *
 * - C6 Host allowlist (DNS rebinding): loopback listener answers only `127.0.0.1` / `localhost`; the Tailscale
 *   listener only a Tailscale IPv4 literal, a `*.ts.net` MagicDNS name, or a single-label MagicDNS short name
 *   (a rebinding attacker needs a public multi-label domain). Anything else → 421.
 * - C6 Origin allowlist (cross-site WebSocket hijacking): a request that carries `Origin` must come from a
 *   loopback page, the Tauri webview (`tauri://localhost`, `http(s)://tauri.localhost`) or the very host it
 *   addresses. Anything else → 403. Native clients (CLI, Swift, Bun) send no Origin.
 * - C11 no secrets in URLs: a `token` / `access_token` / `bearer` query parameter → 400 (never logged).
 * - C14 remote auth-failure rate limit: more than 10 failed authentications from one remote address within
 *   10 minutes → 429 until the window passes. Never applied on loopback (hooks must not be locked out).
 */
import { isTailscaleIPv4, LOOPBACK_V4 } from "../config/bind";
import type { Clock } from "../interfaces";
import type { ListenerClass } from "./http";

const LOCAL_HOSTS: ReadonlySet<string> = new Set([LOOPBACK_V4, "localhost"]);
const TAURI_HOSTS: ReadonlySet<string> = new Set(["tauri.localhost"]);
const SINGLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TS_NET = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/;

/** Query parameter names that would put a credential into a URL (C11). */
export const SECRET_QUERY_PARAMS: readonly string[] = ["token", "access_token", "bearer", "auth"];

/** Host header check for one listener class (C6). `host` is the hostname only (no port), lower case. */
export function hostAllowed(listener: ListenerClass, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (listener === "local") return LOCAL_HOSTS.has(h);
  return isTailscaleIPv4(h) || TS_NET.test(h) || (SINGLE_LABEL.test(h) && !LOCAL_HOSTS.has(h));
}

/** Origin header check (C6). `requestHost` is the (already allowed) hostname the request addressed. */
export function originAllowed(origin: string, requestHost: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol === "tauri:") return u.hostname === "localhost";
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  return LOCAL_HOSTS.has(h) || TAURI_HOSTS.has(h) || h === requestHost.toLowerCase();
}

export function hasSecretQuery(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY_PARAMS.includes(key.toLowerCase())) return true;
  }
  return false;
}

export interface AuthFailureLimiterOptions {
  /** Failures allowed per address within the window. Default 10. */
  maxFailures?: number;
  /** Default 10 minutes. */
  windowMs?: number;
  /** Addresses tracked at most (oldest dropped). Default 1024. */
  maxAddresses?: number;
}

/** C14: per-address failed-auth counter with a fixed window. */
export class AuthFailureLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxAddresses: number;
  private readonly failures = new Map<string, { count: number; since: number }>();

  constructor(
    private readonly clock: Clock,
    opts: AuthFailureLimiterOptions = {},
  ) {
    this.max = opts.maxFailures ?? 10;
    this.windowMs = opts.windowMs ?? 10 * 60 * 1000;
    this.maxAddresses = opts.maxAddresses ?? 1024;
  }

  /** true while `addr` has used up its failures in the current window. */
  blocked(addr: string): boolean {
    const f = this.current(addr);
    return f !== undefined && f.count >= this.max;
  }

  fail(addr: string): void {
    const now = this.clock.now();
    const f = this.current(addr) ?? { count: 0, since: now };
    f.count++;
    this.failures.delete(addr);
    this.failures.set(addr, f);
    while (this.failures.size > this.maxAddresses) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  private current(addr: string): { count: number; since: number } | undefined {
    const f = this.failures.get(addr);
    if (f && this.clock.now() - f.since >= this.windowMs) {
      this.failures.delete(addr);
      return undefined;
    }
    return f;
  }
}
