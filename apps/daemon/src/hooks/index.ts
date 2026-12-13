/**
 * Hook ingest — POST /v1/hooks, /v1/hooks/:event, /v1/statusline (SPEC §4.2 as amended by ADR 0001
 * §3.4 and ADR 0002 D14/D21). See ./ingest.ts for the event → state mapping.
 */
export type { HookIngest, PermissionBroker, UnmanagedSessions } from "../interfaces";
export {
  createHookAgentTracker,
  HookAgentTracker,
  type HookAgentTrackerDeps,
  parseTaskNotifications,
  signalsForHook,
} from "./agents";
export { createStopExporter, EXCLUDE_LINE, type StopExporter, type StopExporterOptions } from "./exports";
export { createHookIngestService, DaemonHookIngest, type HookIngestServiceDeps } from "./ingest";
export { DEFAULT_HOOK_RATE_LIMIT, type RateLimitOptions, TokenBucketLimiter } from "./ratelimit";
export {
  createHookRoutes,
  HOOK_MAX_BODY_BYTES,
  type HookRoutes,
  type HookRoutesOptions,
  hookHeaders,
  type RequestTimeoutControl,
} from "./routes";
export { statusForHook } from "./status";
export { parseStatusline } from "./statusline";
export { createUnmanagedSessions, StoreUnmanagedSessions, unmanagedTitle } from "./unmanaged";
