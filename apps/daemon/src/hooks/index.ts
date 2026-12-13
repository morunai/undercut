/**
 * Hook ingest — POST /v1/hooks (SPEC §4.2), implemented in ./ingest.ts.
 *
 * Implemented (payload-independent): status mapping (UserPromptSubmit → working, Notification /
 * PermissionRequest → needs_input, Stop → idle) and SessionStart → Session row + activeSessionId.
 * TODO(M0): the rest of docs/adr/0001-poc.md — SessionStart source semantics (D9), agent rows
 * (D20), the blocking permission flow, statusline relay parsing and Stop exports.
 */
export type { HookIngest, PermissionBroker } from "../interfaces";
export { createHookIngest, type HookIngestDeps } from "./ingest";
export { statusForHook } from "./status";
