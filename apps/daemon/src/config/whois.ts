/**
 * Tailscale peer check for the remote listener (ADR 0002 D7, C15; kept by the H1 baseline: "Tailscale whois login
 * check still applies").
 *
 * Every request on the Tailscale listener is checked before authentication: `tailscale whois --json <peer ip>`
 * must name a login in the allowlist. The allowlist is `CCX_TAILSCALE_LOGINS` (comma-separated) or, by default,
 * the login that owns this Mac's own Tailscale node (`tailscale status --json`: Self.UserID → User[id].LoginName),
 * i.e. only the user's own devices. Fail closed: a missing CLI, a timeout or unparsable output → `unavailable`
 * (503); another login → `forbidden` (403). Answers are cached per address for a minute; requests that arrive together
 * share one lookup, and an `allow` is asked again in the background before it expires.
 */
import type { Clock } from "../interfaces";
import { findTailscale } from "./bind";

export type PeerVerdict = "allow" | "forbidden" | "unavailable";

export type RunJson = (args: string[]) => Promise<unknown>;

export interface TailscaleWhoisOptions {
  /** CLI runner: argv after the binary → parsed JSON, or undefined on any failure. */
  run: RunJson;
  clock: Clock;
  /** Explicit allowlist (CCX_TAILSCALE_LOGINS). Empty/undefined → the owner of this node. */
  logins?: readonly string[];
  /** Cache lifetime per peer address. Default 60 s. */
  ttlMs?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** LoginName of the user that owns this node, from `tailscale status --json`. */
export function selfLogin(status: unknown): string | undefined {
  if (!isObj(status) || !isObj(status.Self) || !isObj(status.User)) return undefined;
  const uid = status.Self.UserID;
  if (typeof uid !== "number" && typeof uid !== "string") return undefined;
  const user = status.User[String(uid)];
  return isObj(user) && typeof user.LoginName === "string" && user.LoginName !== "" ? user.LoginName : undefined;
}

/** LoginName of a peer, from `tailscale whois --json <ip>`. */
export function whoisLogin(whois: unknown): string | undefined {
  if (!isObj(whois) || !isObj(whois.UserProfile)) return undefined;
  const login = whois.UserProfile.LoginName;
  return typeof login === "string" && login !== "" ? login : undefined;
}

export function parseLogins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export class TailscaleWhois {
  private readonly cache = new Map<string, { verdict: PeerVerdict; at: number }>();
  private readonly inflight = new Map<string, Promise<PeerVerdict>>();
  private readonly ttl: number;
  private allow: Set<string> | undefined;

  constructor(private readonly opts: TailscaleWhoisOptions) {
    this.ttl = opts.ttlMs ?? 60_000;
    if (opts.logins && opts.logins.length > 0) this.allow = new Set(opts.logins.map((l) => l.toLowerCase()));
  }

  async check(ip: string): Promise<PeerVerdict> {
    const now = this.opts.clock.now();
    const hit = this.cache.get(ip);
    if (hit && now - hit.at < this.ttl) {
      // A peer that keeps talking never waits for the CLI; until the answer comes the old one stands.
      if (hit.verdict === "allow" && now - hit.at >= (this.ttl * 3) / 4) this.refresh(ip, now).catch(() => {});
      return hit.verdict;
    }
    return this.refresh(ip, now);
  }

  private refresh(ip: string, now: number): Promise<PeerVerdict> {
    const running = this.inflight.get(ip);
    if (running) return running;
    const next = this.lookup(ip)
      .then((verdict) => {
        // Failures are not cached: the next request asks again.
        if (verdict !== "unavailable") {
          this.cache.set(ip, { verdict, at: now });
          if (this.cache.size > 1024) this.cache.delete(this.cache.keys().next().value as string);
        }
        return verdict;
      })
      .finally(() => this.inflight.delete(ip));
    this.inflight.set(ip, next);
    return next;
  }

  private async lookup(ip: string): Promise<PeerVerdict> {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return "forbidden";
    if (!this.allow) {
      const self = selfLogin(await this.opts.run(["status", "--json"]));
      if (!self) return "unavailable";
      this.allow = new Set([self.toLowerCase()]);
    }
    const login = whoisLogin(await this.opts.run(["whois", "--json", ip]));
    if (!login) return "unavailable";
    return this.allow.has(login.toLowerCase()) ? "allow" : "forbidden";
  }
}

/** `tailscale <args>` with a timeout; parsed JSON or undefined (missing CLI, failure, timeout, bad JSON). */
export function tailscaleJsonRunner(bin = "tailscale", timeoutMs = 2000): RunJson {
  return async (args) => {
    const cli = findTailscale(bin);
    if (!cli) return undefined;
    try {
      const proc = Bun.spawn([cli, ...args], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: timeoutMs });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code !== 0) return undefined;
      return JSON.parse(out) as unknown;
    } catch {
      return undefined;
    }
  };
}

/**
 * ADR 0002 D5, C4: `tailscale serve` / `funnel` forwarding to the daemon's port would put the loopback listener
 * (hooks, PTY, every route as `local`) on the tailnet or the internet, bypassing the remote listener's checks.
 * Returns a description of the offending entry, or undefined when `serve status --json` never targets `port`.
 */
export function servesDaemonPort(serveStatus: unknown, port: number): string | undefined {
  if (serveStatus === undefined) return undefined;
  const text = JSON.stringify(serveStatus);
  const re = new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0):${port}(?![0-9])`, "i");
  const hit = re.exec(text);
  if (!hit) return undefined;
  const funnel =
    isObj(serveStatus) && isObj(serveStatus.AllowFunnel) && Object.values(serveStatus.AllowFunnel).some(Boolean);
  return `${funnel ? "tailscale funnel" : "tailscale serve"} forwards to ${hit[0]}`;
}
