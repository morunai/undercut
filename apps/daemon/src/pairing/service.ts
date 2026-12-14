/**
 * Pairing without commands (docs/api-changes-2026-12.md "QA round" §1; ADR 0002 D11).
 *
 *   Mac: POST /v1/pairing (loopback, the Mac's own token) → one pairing window: a short code (`XXXX-XXXX`, 40 bits,
 *        single use, 5 minutes) and a QR payload { v, hosts, port, code, fingerprint }.
 *   Phone: POST /v1/pairing/claim { code, deviceName } (no Authorization, Tailscale listener, rate-limited, constant-
 *        time compare) → a pending claim + a poll secret. The Mac gets `pairing.requested` and asks the user.
 *   Mac: POST /v1/pairing/:id/approve | deny. Approve creates a Device with its own token `ccxd_<id>.<secret>`; only
 *        its SHA-256 is stored. The phone's next poll (POST /v1/pairing/claim/poll) receives the token exactly once.
 *
 * - One window at a time; a new offer replaces the code. 5 wrong codes burn the window (the Mac must open a new one).
 * - Claims from this Mac itself (loopback or its own Tailscale address) are refused unless `allowLoopbackClaim`
 *   (simulator, tests): a same-user process must not pair itself without the user noticing; they still need approval.
 * - A device token is looked up by its non-secret id part, then compared as SHA-256 in constant time.
 * - The Mac's own token (`$CCX_HOME/token`) keeps working unchanged; device tokens are revoked one by one.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  ListDevicesResponse,
  PairingClaim,
  PairingClaimRequest,
  PairingClaimResponse,
  PairingDecisionResponse,
  PairingOffer,
  PairingPayload,
  PairingPollResponse,
  PairingReachability,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, EventBus, IdProvider } from "../interfaces";
import type { AuditLog } from "../permissions/audit";
import { AuthFailureLimiter } from "../server/guards";
import type { DeviceQueries } from "../store/sqlite";

export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_CLAIM_TTL_MS = 5 * 60_000;
/** Wrong codes before the window closes (ADR 0002 D11). */
export const PAIRING_MAX_FAILURES = 5;
/** Claim attempts (right or wrong) and unknown polls per address per window of 10 minutes. */
export const PAIRING_MAX_ATTEMPTS = 20;
export const DEVICE_TOKEN_PREFIX = "ccxd_";
export const QR_PREFIX = "ccx-pair:v1:";

/** Crockford base32 without I, L, O, U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `XXXX-XXXX` from 40 random bits. */
export function newPairingCode(): string {
  const bytes = randomBytes(5);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out = (ALPHABET[Number(bits & 31n)] as string) + out;
    bits >>= 5n;
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** What a typed or scanned code compares as: upper case, no separators, O→0, I/L→1. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

function equalSecret(a: string, b: string): boolean {
  const ha = sha256(a);
  const hb = sha256(b);
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** `xxxx-xxxx-xxxx-xxxx`: a daemon identity a phone can compare (changes with `ccx token rotate`). */
export function daemonFingerprint(token: string): string {
  const hex = sha256(`ccx-fingerprint\0${token}`).toString("hex").slice(0, 16);
  return hex.match(/.{4}/g)?.join("-") ?? hex;
}

/** Where a claim came from. `listener` decides whether it is this Mac (loopback). */
export interface ClaimOrigin {
  address: string;
  listener: "local" | "remote";
}

export interface PairingServiceDeps {
  store: DeviceQueries;
  bus: EventBus;
  clock: Clock;
  ids: IdProvider;
  /** The Mac's own token (fingerprint). */
  token: () => string;
  /** Port the phone connects to. */
  port: () => number;
  reachability: () => Promise<PairingReachability>;
  /** This Mac's name for the phone's list. */
  name?: string;
  /** This Mac's own Tailscale addresses: a claim from one of them is this Mac, not a phone. */
  ownAddresses?: () => readonly string[];
  /** Tailscale whois of a peer (login / node name), best effort. */
  peerInfo?: (address: string) => Promise<{ login?: string; node?: string } | undefined>;
  /** Simulator and tests: accept claims made on this Mac (still need the Mac's approval). Default false. */
  allowLoopbackClaim?: boolean;
  /** A device was revoked: close its sockets. */
  onRevoke?: (deviceId: string) => void;
  audit?: AuditLog;
  codeTtlMs?: number;
  claimTtlMs?: number;
}

interface Window {
  id: string;
  code: string;
  expiresAt: number;
  failures: number;
}

interface ClaimState {
  claim: PairingClaim;
  pollToken: string;
  /** Issued token waiting for the claimant's poll (delivered once, then forgotten). */
  token?: string;
}

export class PairingService {
  private window: Window | undefined;
  private readonly claims = new Map<string, ClaimState>();
  private readonly limiter: AuthFailureLimiter;
  private readonly lastTouch = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: PairingServiceDeps) {
    this.limiter = new AuthFailureLimiter(deps.clock, { maxFailures: PAIRING_MAX_ATTEMPTS, windowMs: 10 * 60_000 });
    this.timer = setInterval(() => this.sweep(), 5_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  fingerprint(): string {
    return daemonFingerprint(this.deps.token());
  }

  // -- Mac side -----------------------------------------------------------------------------------

  async offer(): Promise<PairingOffer> {
    this.sweep();
    const now = this.deps.clock.now();
    const code = newPairingCode();
    const window: Window = {
      id: `pai_${randomBytes(8).toString("hex")}`,
      code,
      expiresAt: now + (this.deps.codeTtlMs ?? PAIRING_CODE_TTL_MS),
      failures: 0,
    };
    this.window = window;
    const reachability = await this.deps.reachability();
    const hosts = reachability.hosts
      .filter((h) => h.listening && (h.kind === "magicdns" || h.kind === "tailscale"))
      .map((h) => h.host);
    if (this.deps.allowLoopbackClaim) hosts.push("127.0.0.1");
    const payload: PairingPayload = {
      v: 1,
      hosts,
      port: this.deps.port(),
      code,
      fingerprint: this.fingerprint(),
      ...(this.deps.name ? { name: this.deps.name } : {}),
      expiresAt: window.expiresAt,
    };
    this.deps.audit?.write({ kind: "pairing.opened", actor: { credential: "local", listener: "local" } });
    return {
      pairingId: window.id,
      code,
      expiresAt: window.expiresAt,
      payload,
      qr: `${QR_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`,
      reachability,
    };
  }

  /** Close the pairing window (the Mac's dialog was dismissed). Pending claims stay answerable. */
  cancel(): void {
    this.window = undefined;
  }

  pending(): PairingClaim[] {
    this.sweep();
    return [...this.claims.values()]
      .map((c) => c.claim)
      .filter((c) => c.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  approve(claimId: string): PairingDecisionResponse {
    this.sweep();
    const state = this.pendingClaim(claimId);
    const now = this.deps.clock.now();
    const id = this.deps.ids.newId("device");
    const token = `${DEVICE_TOKEN_PREFIX}${id}.${randomBytes(32).toString("base64url")}`;
    const peer = state.claim.peer;
    const device = this.deps.store.insertDevice(
      {
        id,
        name: state.claim.deviceName,
        createdAt: now,
        ...(peer.login ? { login: peer.login } : {}),
        ...(peer.node ? { node: peer.node } : {}),
      },
      sha256(token).toString("hex"),
    );
    state.token = token;
    // The claimant has until the claim's expiry (at least a minute) to fetch the token.
    state.claim = {
      ...state.claim,
      status: "approved",
      deviceId: id,
      expiresAt: Math.max(state.claim.expiresAt, now + 60_000),
    };
    this.deps.audit?.write({ kind: "device.paired", deviceId: id, name: device.name, peer: peer.address });
    this.deps.bus.publish("pairing.resolved", { claim: state.claim, device });
    return { claim: state.claim, device };
  }

  deny(claimId: string): PairingDecisionResponse {
    this.sweep();
    const state = this.pendingClaim(claimId);
    state.claim = { ...state.claim, status: "denied" };
    this.deps.audit?.write({ kind: "pairing.denied", name: state.claim.deviceName, peer: state.claim.peer.address });
    this.deps.bus.publish("pairing.resolved", { claim: state.claim });
    return { claim: state.claim };
  }

  devices(): ListDevicesResponse {
    return { devices: this.deps.store.listDevices() };
  }

  revoke(deviceId: string): void {
    if (!this.deps.store.deleteDevice(deviceId)) throw new CcxError("not_found", `device ${deviceId} not found`);
    this.lastTouch.delete(deviceId);
    this.deps.audit?.write({ kind: "device.revoked", deviceId });
    this.deps.onRevoke?.(deviceId);
    this.deps.bus.publish("device.revoked", { deviceId });
  }

  // -- phone side (unauthenticated) ---------------------------------------------------------------

  async claim(req: PairingClaimRequest, origin: ClaimOrigin): Promise<PairingClaimResponse> {
    this.sweep();
    const addr = origin.address || origin.listener;
    if (this.limiter.blocked(addr)) throw new CcxError("rate_limited", "too many pairing attempts; try again later");
    this.limiter.fail(addr); // every attempt counts
    const local = origin.listener === "local" || (this.deps.ownAddresses?.() ?? []).includes(origin.address);
    if (local && !this.deps.allowLoopbackClaim) {
      throw new CcxError("forbidden", "pairing claims come from the phone over Tailscale, not from this Mac");
    }
    const window = this.window;
    const now = this.deps.clock.now();
    if (!window || window.expiresAt <= now) {
      this.window = undefined;
      throw new CcxError("not_found", "no pairing code is open: choose Pair iPhone on the Mac and scan the new code");
    }
    if (!equalSecret(normalizeCode(req.code), normalizeCode(window.code))) {
      window.failures++;
      if (window.failures >= PAIRING_MAX_FAILURES) this.window = undefined;
      this.deps.audit?.write({ kind: "pairing.failed", peer: origin.address, failures: window.failures });
      throw new CcxError("forbidden", "that code is not valid: check it on the Mac");
    }
    this.window = undefined; // single use
    const deviceName =
      req.deviceName
        .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
        .trim()
        .slice(0, 100) || "iPhone";
    const info = local ? undefined : await this.deps.peerInfo?.(origin.address).catch(() => undefined);
    const claim: PairingClaim = {
      id: `pcl_${randomBytes(8).toString("hex")}`,
      deviceName,
      status: "pending",
      createdAt: now,
      expiresAt: now + (this.deps.claimTtlMs ?? PAIRING_CLAIM_TTL_MS),
      peer: {
        address: origin.address || "127.0.0.1",
        local,
        ...(info?.login ? { login: info.login } : {}),
        ...(info?.node ? { node: info.node } : {}),
      },
    };
    const pollToken = randomBytes(24).toString("base64url");
    this.claims.set(claim.id, { claim, pollToken });
    this.deps.audit?.write({ kind: "pairing.claimed", name: deviceName, peer: claim.peer.address });
    this.deps.bus.publish("pairing.requested", { claim });
    return {
      claimId: claim.id,
      pollToken,
      status: "pending",
      expiresAt: claim.expiresAt,
      fingerprint: this.fingerprint(),
      ...(this.deps.name ? { name: this.deps.name } : {}),
    };
  }

  poll(pollToken: string, origin: ClaimOrigin): PairingPollResponse {
    this.sweep();
    const addr = origin.address || origin.listener;
    const state = [...this.claims.values()].find((c) => equalSecret(c.pollToken, pollToken));
    if (!state) {
      if (this.limiter.blocked(addr)) throw new CcxError("rate_limited", "too many pairing attempts; try again later");
      this.limiter.fail(addr);
      throw new CcxError("not_found", "unknown or finished pairing request");
    }
    const { claim } = state;
    const res: PairingPollResponse = {
      status: claim.status,
      expiresAt: claim.expiresAt,
      fingerprint: this.fingerprint(),
    };
    if (claim.status === "approved" && state.token) {
      res.deviceId = claim.deviceId as string;
      res.token = state.token;
      this.claims.delete(claim.id); // delivered once
    } else if (claim.status !== "pending") {
      this.claims.delete(claim.id);
    }
    return res;
  }

  // -- authentication ------------------------------------------------------------------------------

  /** Device id for a valid device token, else undefined. Never throws. */
  authenticate(presented: string): string | undefined {
    if (!presented.startsWith(DEVICE_TOKEN_PREFIX)) return undefined;
    const rest = presented.slice(DEVICE_TOKEN_PREFIX.length);
    const dot = rest.indexOf(".");
    if (dot <= 0) return undefined;
    const id = rest.slice(0, dot);
    if (!/^dev_[0-9a-z]{1,40}$/.test(id)) return undefined;
    const row = this.deps.store.getDevice(id);
    if (!row) return undefined;
    const want = Buffer.from(row.tokenSha256, "hex");
    const got = sha256(presented);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
    const now = this.deps.clock.now();
    if (now - (this.lastTouch.get(id) ?? 0) >= 60_000) {
      this.lastTouch.set(id, now);
      this.deps.store.touchDevice(id, now);
    }
    return id;
  }

  // -- helpers -------------------------------------------------------------------------------------

  private pendingClaim(claimId: string): ClaimState {
    const state = this.claims.get(claimId);
    if (!state) throw new CcxError("not_found", `pairing request ${claimId} not found (it may have expired)`);
    if (state.claim.status !== "pending") {
      throw new CcxError("conflict", `pairing request ${claimId} was already ${state.claim.status}`);
    }
    return state;
  }

  /** Expire unanswered claims, and devices whose token was approved but never fetched. */
  sweep(): void {
    const now = this.deps.clock.now();
    if (this.window && this.window.expiresAt <= now) this.window = undefined;
    for (const [id, state] of this.claims) {
      if (state.claim.expiresAt > now) continue;
      if (state.claim.status === "pending") {
        state.claim = { ...state.claim, status: "expired" };
        this.deps.bus.publish("pairing.resolved", { claim: state.claim });
        // Kept a little longer so the phone's next poll learns it expired.
        state.claim.expiresAt = now + 60_000;
        continue;
      }
      if (state.claim.status === "approved" && state.token && state.claim.deviceId) {
        // Never fetched: the device could never use it. Remove it again.
        if (this.deps.store.deleteDevice(state.claim.deviceId)) {
          this.deps.audit?.write({ kind: "device.revoked", deviceId: state.claim.deviceId, reason: "never fetched" });
          this.deps.bus.publish("device.revoked", { deviceId: state.claim.deviceId });
        }
      }
      this.claims.delete(id);
    }
  }
}
