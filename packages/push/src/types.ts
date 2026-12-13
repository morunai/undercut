export type ApnsEnvironment = "development" | "production";

/** Contents of `$CCX_HOME/apns.json`. */
export interface ApnsConfig {
  /** Path to the `.p8` auth key. Absolute, `~/…`, or relative to `$CCX_HOME`. */
  keyPath: string;
  /** 10-character Key ID from the Apple developer portal (JWT `kid`). */
  keyId: string;
  /** 10-character Team ID (JWT `iss`). */
  teamId: string;
  /** iOS app bundle id, sent as `apns-topic`. */
  bundleId: string;
  /** `development` → api.sandbox.push.apple.com, `production` → api.push.apple.com. */
  environment: ApnsEnvironment;
  /** Optional transport override: `http2` (default, node:http2) or `curl` (spawns `curl --http2`). */
  transport?: TransportKind;
  /** Optional endpoint override (`https://host[:port]`), for testing only. */
  endpoint?: string;
}

export type TransportKind = "http2" | "curl";

export type PushKind = "permission_request" | "needs_input" | "done" | "permission_resolved";

/** A fully-built notification: JSON payload plus the APNs request headers it needs. */
export interface ApnsNotification {
  kind: PushKind;
  payload: Record<string, unknown>;
  /** `apns-push-type`. */
  pushType: "alert" | "background";
  /** `apns-priority`: 10 = immediate, 5 = power-considerate (required for background pushes). */
  priority: 10 | 5 | 1;
  /** `apns-collapse-id` (≤ 64 bytes). */
  collapseId?: string;
  /** `apns-expiration` in UNIX seconds. 0 = deliver once, do not store. Omitted = APNs default. */
  expiration?: number;
}

export interface SendResult {
  ok: boolean;
  /** HTTP status from APNs, or 0 when nothing was sent / no response was received. */
  status: number;
  /** `apns-id` of the (last) request. */
  apnsId?: string;
  /** APNs `reason` string (e.g. `BadDeviceToken`) or a local reason (`Disabled`, `PayloadTooLarge`, `NetworkError`, …). */
  reason?: string;
  /**
   * True when the device token is permanently invalid for this app/environment
   * (400 BadDeviceToken / DeviceTokenNotForTopic, 410 Unregistered / ExpiredToken).
   * The caller must stop using (delete) this token.
   */
  dropDeviceToken: boolean;
  /** Number of HTTP requests made (0 when skipped). */
  attempts: number;
  /** Set when the sender did not attempt delivery at all. */
  skipped?: "disabled" | "invalid";
}

export interface SendManyResult {
  results: Array<{ deviceToken: string; result: SendResult }>;
  /** Tokens for which `dropDeviceToken` was true. */
  tokensToDrop: string[];
}

export interface PushSender {
  /** False for the no-op sender used when apns.json is missing/invalid. */
  readonly enabled: boolean;
  /** Why the sender is disabled (undefined when enabled). Never contains secrets. */
  readonly disabledReason?: string;
  send(deviceToken: string, notification: ApnsNotification): Promise<SendResult>;
  sendMany(deviceTokens: readonly string[], notification: ApnsNotification): Promise<SendManyResult>;
  close(): Promise<void>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export const consoleLogger: Logger = {
  info: (m) => console.log(`[ccx/push] ${m}`),
  warn: (m) => console.warn(`[ccx/push] ${m}`),
  error: (m) => console.error(`[ccx/push] ${m}`),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** Log-safe rendering of a device token (never log the full token). */
export function redactToken(token: string): string {
  return token.length <= 8 ? "…" : `${token.slice(0, 6)}…(${token.length})`;
}
