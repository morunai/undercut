/**
 * APNs provider authentication tokens (ES256 JWT).
 *
 * Apple rules (developer.apple.com, "Establishing a token-based connection to APNs"):
 *  - header {alg: "ES256", kid: <Key ID>}, claims {iss: <Team ID>, iat: <seconds>}
 *  - a token older than 1 hour is rejected (403 ExpiredProviderToken)
 *  - refreshing more than once every 20 minutes may be rejected (429 TooManyProviderTokenUpdates)
 *
 * So: cache one token, proactively mint a new one after 50 minutes, and only allow a
 * forced refresh (after ExpiredProviderToken) when the cached token is ≥ 20 minutes old.
 */
import { createPrivateKey, sign, type KeyObject } from "node:crypto";

export const TOKEN_REFRESH_AFTER_MS = 50 * 60_000;
export const TOKEN_MIN_REFRESH_INTERVAL_MS = 20 * 60_000;

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

/** Parse a `.p8` (PKCS#8 PEM) key and ensure it is an EC P-256 key. Throws without echoing key material. */
export function loadSigningKey(pem: string | Buffer | KeyObject): KeyObject {
  let key: KeyObject;
  try {
    key = typeof pem === "object" && "asymmetricKeyType" in pem ? pem : createPrivateKey(pem as string | Buffer);
  } catch {
    throw new Error("APNs auth key is not a valid PEM private key");
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ec") {
    throw new Error("APNs auth key must be an EC private key");
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve && curve !== "prime256v1" && curve !== "P-256") {
    throw new Error(`APNs auth key must use curve P-256 (got ${curve})`);
  }
  return key;
}

/** Create a signed ES256 provider token. `iatSeconds` is the issued-at time in UNIX seconds. */
export function signProviderToken(key: KeyObject, keyId: string, teamId: string, iatSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: iatSeconds }));
  const input = `${header}.${claims}`;
  // JOSE wants the raw r||s (64 bytes) encoding, not DER.
  const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

export interface ProviderTokenOptions {
  key: string | Buffer | KeyObject;
  keyId: string;
  teamId: string;
  /** Clock in ms (injectable for tests). */
  now?: () => number;
  refreshAfterMs?: number;
  minRefreshIntervalMs?: number;
}

export class ProviderTokenManager {
  private readonly key: KeyObject;
  private readonly now: () => number;
  private readonly refreshAfterMs: number;
  private readonly minRefreshIntervalMs: number;
  private token: string | undefined;
  private issuedAtMs = 0;

  constructor(private readonly opts: ProviderTokenOptions) {
    this.key = loadSigningKey(opts.key);
    this.now = opts.now ?? Date.now;
    this.refreshAfterMs = opts.refreshAfterMs ?? TOKEN_REFRESH_AFTER_MS;
    this.minRefreshIntervalMs = opts.minRefreshIntervalMs ?? TOKEN_MIN_REFRESH_INTERVAL_MS;
  }

  /** Current token; minted lazily and re-minted once older than `refreshAfterMs`. */
  get(): string {
    const now = this.now();
    const age = now - this.issuedAtMs;
    // age < 0 means the clock went backwards; mint a fresh token rather than trust the old iat.
    if (!this.token || age >= this.refreshAfterMs || age < 0) this.mint(now);
    return this.token!;
  }

  /** Age of the cached token in ms (Infinity if none). */
  ageMs(): number {
    return this.token ? this.now() - this.issuedAtMs : Number.POSITIVE_INFINITY;
  }

  /**
   * Force a new token (after 403 ExpiredProviderToken). Refuses — returns false — when the
   * cached token is younger than `minRefreshIntervalMs`, because Apple throttles token updates.
   */
  forceRefresh(): boolean {
    if (this.token && this.ageMs() >= 0 && this.ageMs() < this.minRefreshIntervalMs) return false;
    this.mint(this.now());
    return true;
  }

  private mint(nowMs: number) {
    this.token = signProviderToken(this.key, this.opts.keyId, this.opts.teamId, Math.floor(nowMs / 1000));
    this.issuedAtMs = nowMs;
  }
}
