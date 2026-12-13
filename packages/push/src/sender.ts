import { randomUUID, type KeyObject } from "node:crypto";
import { loadApnsConfig, resolveCcxHome } from "./config.ts";
import { ProviderTokenManager } from "./jwt.ts";
import { MAX_PAYLOAD_BYTES, payloadBytes } from "./payload.ts";
import { CurlTransport, Http2Transport, type ApnsTransport, type TransportResponse } from "./transport.ts";
import {
  consoleLogger,
  redactToken,
  type ApnsConfig,
  type ApnsNotification,
  type Logger,
  type PushSender,
  type SendManyResult,
  type SendResult,
} from "./types.ts";

export const APNS_ORIGINS = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
} as const;

/** Reasons meaning "this device token will never work again for this topic/environment". */
const DROP_TOKEN_400 = new Set(["BadDeviceToken", "DeviceTokenNotForTopic"]);
/** Provider-auth failures that will not fix themselves (config problem). */
const FATAL_AUTH = new Set(["InvalidProviderToken", "MissingProviderToken", "BadCertificate", "BadCertificateEnvironment", "Forbidden"]);

const DEVICE_TOKEN_RE = /^(?:[0-9a-f]{2}){32,100}$/;

export interface ApnsSenderOptions {
  config: ApnsConfig;
  /** The .p8 key (PEM or KeyObject). */
  key: string | Buffer | KeyObject;
  transport?: ApnsTransport;
  logger?: Logger;
  /** ms clock (JWT iat / refresh decisions). */
  now?: () => number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Retries for 429 / 5xx / network errors (not counting the ExpiredProviderToken retry). Default 3. */
  maxRetries?: number;
  /** First backoff delay. Default 1000 ms; doubles each retry. */
  baseDelayMs?: number;
  /** Backoff cap. Default 30 s. */
  maxDelayMs?: number;
  /** Per-request timeout. Default 15 s. */
  requestTimeoutMs?: number;
}

function parseReason(res: TransportResponse): string | undefined {
  if (!res.body) return undefined;
  try {
    const j = JSON.parse(res.body) as { reason?: unknown };
    return typeof j.reason === "string" ? j.reason : undefined;
  } catch {
    return undefined;
  }
}

function retryAfterMs(res: TransportResponse): number | undefined {
  const v = res.headers["retry-after"];
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export class ApnsSender implements PushSender {
  readonly enabled = true;
  readonly disabledReason = undefined;
  readonly origin: string;

  private readonly tokens: ProviderTokenManager;
  private readonly transport: ApnsTransport;
  private readonly log: Logger;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly requestTimeoutMs: number | undefined;
  private fatalLogged = false;

  constructor(private readonly opts: ApnsSenderOptions) {
    const { config } = opts;
    this.origin = config.endpoint ?? APNS_ORIGINS[config.environment];
    this.tokens = new ProviderTokenManager({
      key: opts.key,
      keyId: config.keyId,
      teamId: config.teamId,
      ...(opts.now ? { now: opts.now } : {}),
    });
    this.transport = opts.transport ?? (config.transport === "curl" ? new CurlTransport() : new Http2Transport());
    this.log = opts.logger ?? consoleLogger;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.maxRetries = opts.maxRetries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 1000;
    this.maxDelayMs = opts.maxDelayMs ?? 30_000;
    this.requestTimeoutMs = opts.requestTimeoutMs;
  }

  /** Exponential backoff with jitter in [50%, 100%] of the step. */
  private backoff(retry: number, hintMs?: number): number {
    const step = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (retry - 1));
    const jittered = Math.round(step * (0.5 + 0.5 * this.random()));
    return hintMs !== undefined ? Math.min(this.maxDelayMs, Math.max(jittered, hintMs)) : jittered;
  }

  async send(deviceToken: string, n: ApnsNotification): Promise<SendResult> {
    const token = deviceToken.trim().toLowerCase();
    if (!DEVICE_TOKEN_RE.test(token)) {
      this.log.warn(`not sending ${n.kind}: malformed device token ${redactToken(token)}`);
      return { ok: false, status: 0, reason: "MalformedDeviceToken", dropDeviceToken: true, attempts: 0, skipped: "invalid" };
    }
    const body = JSON.stringify(n.payload);
    const bytes = payloadBytes(n.payload);
    if (bytes > MAX_PAYLOAD_BYTES) {
      this.log.error(`not sending ${n.kind}: payload ${bytes} bytes exceeds ${MAX_PAYLOAD_BYTES}`);
      return { ok: false, status: 0, reason: "PayloadTooLarge", dropDeviceToken: false, attempts: 0, skipped: "invalid" };
    }

    const apnsId = randomUUID();
    const baseHeaders: Record<string, string> = {
      "apns-id": apnsId,
      "apns-topic": this.opts.config.bundleId,
      "apns-push-type": n.pushType,
      "apns-priority": String(n.priority),
      "content-type": "application/json",
    };
    if (n.collapseId !== undefined) baseHeaders["apns-collapse-id"] = n.collapseId;
    if (n.expiration !== undefined) baseHeaders["apns-expiration"] = String(n.expiration);

    let attempts = 0;
    let retries = 0;
    let refreshedProviderToken = false;
    let last: SendResult = { ok: false, status: 0, apnsId, dropDeviceToken: false, attempts: 0 };

    for (;;) {
      attempts++;
      const providerToken = this.tokens.get();
      let res: TransportResponse;
      try {
        res = await this.transport.request({
          origin: this.origin,
          path: `/3/device/${token}`,
          headers: { ...baseHeaders, authorization: `bearer ${providerToken}` },
          body,
          ...(this.requestTimeoutMs !== undefined ? { timeoutMs: this.requestTimeoutMs } : {}),
        });
      } catch (e) {
        last = { ok: false, status: 0, apnsId, reason: "NetworkError", dropDeviceToken: false, attempts };
        if (retries < this.maxRetries) {
          retries++;
          const delay = this.backoff(retries);
          this.log.warn(`${n.kind} → ${redactToken(token)}: ${(e as Error).message}; retry ${retries}/${this.maxRetries} in ${delay}ms`);
          await this.sleep(delay);
          continue;
        }
        this.log.error(`${n.kind} → ${redactToken(token)}: giving up after ${attempts} attempts (${(e as Error).message})`);
        return last;
      }

      const reason = parseReason(res);
      const respId = res.headers["apns-id"] ?? apnsId;
      if (res.status === 200) {
        return { ok: true, status: 200, apnsId: respId, dropDeviceToken: false, attempts };
      }
      last = { ok: false, status: res.status, apnsId: respId, ...(reason ? { reason } : {}), dropDeviceToken: false, attempts };

      // 403 ExpiredProviderToken → mint a new JWT and retry exactly once. If a concurrent send
      // already replaced the token we used, retry with that one instead of asking for another
      // (which would be refused: Apple throttles token updates to one per 20 min).
      if (res.status === 403 && reason === "ExpiredProviderToken") {
        if (!refreshedProviderToken && (this.tokens.get() !== providerToken || this.tokens.forceRefresh())) {
          refreshedProviderToken = true;
          this.log.info(`provider token expired; refreshed and retrying ${n.kind}`);
          continue;
        }
        this.log.error(
          refreshedProviderToken
            ? "ExpiredProviderToken even after refresh — check the system clock"
            : "ExpiredProviderToken for a token younger than 20 min — check the system clock (not refreshing: Apple throttles token updates)",
        );
        return last;
      }

      if (res.status === 410 || (res.status === 400 && reason !== undefined && DROP_TOKEN_400.has(reason))) {
        this.log.info(`${n.kind} → ${redactToken(token)}: ${res.status} ${reason ?? ""}; device token should be dropped`);
        return { ...last, dropDeviceToken: true };
      }

      if (res.status === 429 || res.status >= 500) {
        if (retries < this.maxRetries) {
          retries++;
          const delay = this.backoff(retries, retryAfterMs(res));
          this.log.warn(`${n.kind} → ${redactToken(token)}: ${res.status} ${reason ?? ""}; retry ${retries}/${this.maxRetries} in ${delay}ms`);
          await this.sleep(delay);
          continue;
        }
        this.log.error(`${n.kind} → ${redactToken(token)}: ${res.status} ${reason ?? ""}; giving up after ${attempts} attempts`);
        return last;
      }

      if (res.status === 403 && reason !== undefined && FATAL_AUTH.has(reason)) {
        if (!this.fatalLogged) {
          this.fatalLogged = true;
          this.log.error(`APNs rejected provider auth (${reason}): check keyId/teamId/key file and environment in apns.json`);
        }
        return last;
      }

      this.log.error(`${n.kind} → ${redactToken(token)}: ${res.status} ${reason ?? "(no reason)"}`);
      return last;
    }
  }

  async sendMany(deviceTokens: readonly string[], n: ApnsNotification): Promise<SendManyResult> {
    const unique = [...new Set(deviceTokens)];
    const results = await Promise.all(unique.map(async (deviceToken) => ({ deviceToken, result: await this.send(deviceToken, n) })));
    return { results, tokensToDrop: results.filter((r) => r.result.dropDeviceToken).map((r) => r.deviceToken) };
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}

/** No-op sender used when push is not configured. */
export class DisabledSender implements PushSender {
  readonly enabled = false;
  constructor(readonly disabledReason: string) {}

  async send(): Promise<SendResult> {
    return { ok: false, status: 0, reason: "Disabled", dropDeviceToken: false, attempts: 0, skipped: "disabled" };
  }

  async sendMany(deviceTokens: readonly string[]): Promise<SendManyResult> {
    const result = await this.send();
    return { results: [...new Set(deviceTokens)].map((deviceToken) => ({ deviceToken, result })), tokensToDrop: [] };
  }

  async close(): Promise<void> {}
}

export interface CreatePushSenderOptions extends Omit<ApnsSenderOptions, "config" | "key"> {
  /** Defaults to $CCX_HOME, then ~/.ccx. */
  ccxHome?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Build a sender from `$CCX_HOME/apns.json`. Missing or invalid config yields a DisabledSender
 * (logged exactly once, here); it never throws.
 */
export function createPushSender(opts: CreatePushSenderOptions = {}): PushSender {
  const { ccxHome, env, ...senderOpts } = opts;
  const log = opts.logger ?? consoleLogger;
  const home = ccxHome ?? resolveCcxHome(env ?? process.env);
  const loaded = loadApnsConfig(home);
  if (!loaded.ok) {
    if (loaded.missing) log.info(`push disabled: ${loaded.reason}`);
    else log.warn(`push disabled: ${loaded.reason}`);
    return new DisabledSender(loaded.reason);
  }
  for (const w of loaded.warnings) log.warn(w);
  const sender = new ApnsSender({ ...senderOpts, config: loaded.config, key: loaded.key });
  log.info(`push enabled (${loaded.config.environment}, topic ${loaded.config.bundleId}, ${sender.origin})`);
  return sender;
}
