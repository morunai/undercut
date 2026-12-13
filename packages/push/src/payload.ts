/**
 * Notification payload builders. Identifiers here are a contract with the iOS app —
 * see API_CONTRACT.md before changing any of them.
 */
import { createHash } from "node:crypto";
import type { ApnsNotification } from "./types.ts";

/** APNs maximum payload size for regular remote notifications (bytes, UTF-8 JSON). */
export const MAX_PAYLOAD_BYTES = 4096;
/** APNs maximum `apns-collapse-id` size (bytes). */
export const MAX_COLLAPSE_ID_BYTES = 64;

export const PERMISSION_CATEGORY = "CCX_PERMISSION";
export const PERMISSION_ACTION_ALLOW = "ALLOW";
export const PERMISSION_ACTION_DENY = "DENY";
export const NEEDS_INPUT_CATEGORY = "CCX_NEEDS_INPUT";
export const DONE_CATEGORY = "CCX_DONE";

/** Initial cap on body length before byte-size fitting (characters). */
const BODY_SOFT_LIMIT = 1000;
const TITLE_SOFT_LIMIT = 120;

/** Minimal thread shape needed for pushes (structurally compatible with protocol `Thread`). */
export interface PushThread {
  id: string;
  title: string;
  /** Optional project name, shown in the subtitle. */
  projectName?: string;
}

/** A pending permission request (built by the daemon from the permission hook payload). */
export interface PushPermissionRequest {
  /** ccx permission id — the iOS action answers `POST /v1/permissions/:id`. */
  id: string;
  /** Claude Code tool name, e.g. `Bash`, `Edit`, `mcp__github__create_issue`. */
  toolName: string;
  /** Raw `tool_input` from the hook payload; used to derive the body when `summary` is absent. */
  toolInput?: unknown;
  /** Pre-rendered one-line summary; overrides the toolInput-derived body. */
  summary?: string;
  /** When the daemon stops waiting (ms since epoch). Becomes `apns-expiration`. */
  expiresAt?: number;
}

export class PayloadTooLargeError extends Error {
  constructor(readonly bytes: number, readonly limit = MAX_PAYLOAD_BYTES) {
    super(`APNs payload is ${bytes} bytes (limit ${limit})`);
    this.name = "PayloadTooLargeError";
  }
}

export function payloadBytes(payload: unknown): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

export function assertPayloadSize(payload: unknown, limit = MAX_PAYLOAD_BYTES): void {
  const bytes = payloadBytes(payload);
  if (bytes > limit) throw new PayloadTooLargeError(bytes, limit);
}

/** Truncate to at most `max` code points, never splitting a surrogate pair; appends "…". */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 1) return "…".slice(0, Math.max(0, max));
  return `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** Collapse ids over 64 bytes are hashed (the iOS app correlates via `ccx.permissionId`, not the collapse id). */
export function collapseIdFor(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_COLLAPSE_ID_BYTES) return raw;
  return `h:${createHash("sha256").update(raw).digest("hex").slice(0, 62)}`;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** One-line-ish human summary of a tool call for the notification body. */
export function summarizeToolInput(toolName: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  switch (toolName) {
    case "Bash":
      return str(i.command) ?? str(i.description) ?? "Run a shell command";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "Read":
      return str(i.file_path) ?? toolName;
    case "NotebookEdit":
      return str(i.notebook_path) ?? toolName;
    case "WebFetch":
      return str(i.url) ?? toolName;
    case "WebSearch":
      return str(i.query) ?? toolName;
    case "Glob":
    case "Grep":
      return str(i.pattern) ?? toolName;
    case "Task":
    case "Agent":
      return str(i.description) ?? str(i.prompt) ?? toolName;
  }
  if (input === undefined || input === null) return toolName;
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return toolName;
  }
}

/** Human label for a tool name (`mcp__github__create_issue` → `github · create_issue`). */
export function toolLabel(toolName: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return m ? `${m[1]} · ${m[2]}` : toolName;
}

function subtitleFor(thread: PushThread): string {
  return thread.projectName ? `${thread.title} · ${thread.projectName}` : thread.title;
}

interface AlertParts {
  title: string;
  subtitle?: string;
  body: string;
}

/**
 * Build `payload` with `alert` filled in, shrinking body (then subtitle/title) until it
 * fits in MAX_PAYLOAD_BYTES. Throws PayloadTooLargeError if even empty text doesn't fit.
 */
function fitAlert(build: (alert: AlertParts) => Record<string, unknown>, alert: AlertParts): Record<string, unknown> {
  let parts: AlertParts = {
    title: truncate(alert.title, TITLE_SOFT_LIMIT),
    ...(alert.subtitle !== undefined ? { subtitle: truncate(alert.subtitle, TITLE_SOFT_LIMIT) } : {}),
    body: truncate(alert.body, BODY_SOFT_LIMIT),
  };
  let payload = build(parts);
  if (payloadBytes(payload) <= MAX_PAYLOAD_BYTES) return payload;

  // Binary-search the longest body that fits.
  const bodyChars = Array.from(parts.body).length;
  let lo = 0;
  let hi = bodyChars;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (payloadBytes(build({ ...parts, body: truncate(alert.body, mid) })) <= MAX_PAYLOAD_BYTES) lo = mid;
    else hi = mid - 1;
  }
  parts = { ...parts, body: truncate(alert.body, lo) };
  payload = build(parts);
  if (payloadBytes(payload) <= MAX_PAYLOAD_BYTES) return payload;

  // Pathological (huge ids/titles): squeeze subtitle and title hard.
  parts = { title: truncate(parts.title, 40), ...(parts.subtitle ? { subtitle: truncate(parts.subtitle, 40) } : {}), body: "" };
  payload = build(parts);
  assertPayloadSize(payload);
  return payload;
}

function alertObject(a: AlertParts) {
  return a.subtitle !== undefined && a.subtitle !== ""
    ? { title: a.title, subtitle: a.subtitle, body: a.body }
    : { title: a.title, body: a.body };
}

/**
 * Permission request with Allow / Deny actions (category CCX_PERMISSION).
 * Collapses on the permission id, groups by thread, time-sensitive, mutable-content
 * (so a Notification Service Extension may enrich it).
 */
export function permissionRequest(
  thread: PushThread,
  request: PushPermissionRequest,
  opts: { now?: () => number } = {},
): ApnsNotification {
  const label = toolLabel(request.toolName);
  const body = request.summary ?? summarizeToolInput(request.toolName, request.toolInput);
  const payload = fitAlert(
    (alert) => ({
      aps: {
        alert: alertObject(alert),
        category: PERMISSION_CATEGORY,
        "thread-id": thread.id,
        "interruption-level": "time-sensitive",
        "mutable-content": 1,
        sound: "default",
        "relevance-score": 1,
      },
      ccx: {
        type: "permission_request",
        permissionId: request.id,
        threadId: thread.id,
        toolName: request.toolName,
      },
    }),
    { title: `Allow ${label}?`, subtitle: subtitleFor(thread), body },
  );
  const now = opts.now ?? Date.now;
  return {
    kind: "permission_request",
    payload,
    pushType: "alert",
    priority: 10,
    collapseId: collapseIdFor(request.id),
    // A stale permission prompt is useless: don't let APNs store it past the daemon's timeout.
    ...(request.expiresAt !== undefined ? { expiration: Math.max(Math.floor(request.expiresAt / 1000), Math.floor(now() / 1000) + 1) } : {}),
  };
}

/** Claude is waiting for input (Notification hook). */
export function needsInput(thread: PushThread, opts: { message?: string } = {}): ApnsNotification {
  const payload = fitAlert(
    (alert) => ({
      aps: {
        alert: alertObject(alert),
        category: NEEDS_INPUT_CATEGORY,
        "thread-id": thread.id,
        "interruption-level": "active",
        sound: "default",
      },
      ccx: { type: "needs_input", threadId: thread.id },
    }),
    { title: thread.title, ...(thread.projectName ? { subtitle: thread.projectName } : {}), body: opts.message ?? "Claude is waiting for your input" },
  );
  return { kind: "needs_input", payload, pushType: "alert", priority: 10, collapseId: collapseIdFor(`input:${thread.id}`) };
}

/** Thread finished a turn (Stop hook). `failed` marks a failed run. */
export function done(thread: PushThread, opts: { summary?: string; failed?: boolean } = {}): ApnsNotification {
  const failed = opts.failed === true;
  const payload = fitAlert(
    (alert) => ({
      aps: {
        alert: alertObject(alert),
        category: DONE_CATEGORY,
        "thread-id": thread.id,
        "interruption-level": "active",
        sound: "default",
      },
      ccx: { type: "done", threadId: thread.id, status: failed ? "failed" : "done" },
    }),
    {
      title: thread.title,
      ...(thread.projectName ? { subtitle: thread.projectName } : {}),
      body: opts.summary ?? (failed ? "Failed" : "Finished"),
    },
  );
  return { kind: "done", payload, pushType: "alert", priority: 10, collapseId: collapseIdFor(`done:${thread.id}`) };
}

/**
 * Silent (background) push telling the app a permission was answered elsewhere (TUI, desktop,
 * timeout) so it can remove the delivered CCX_PERMISSION notification. Best-effort: iOS throttles
 * background pushes.
 */
export function permissionResolved(
  thread: PushThread,
  permissionId: string,
  decision: "allow" | "deny" | "timeout" | "cancelled",
): ApnsNotification {
  const payload = {
    aps: { "content-available": 1 },
    ccx: { type: "permission_resolved", permissionId, threadId: thread.id, decision },
  };
  assertPayloadSize(payload);
  return { kind: "permission_resolved", payload, pushType: "background", priority: 5 };
}
