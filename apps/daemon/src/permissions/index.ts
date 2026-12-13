/**
 * Permissions — PermissionRequest long-poll broker (ADR 0001 D12–D17, ADR 0002 D15/D16, H2 baseline,
 * DECISIONS 2026-12-13: 600 s hook / 590 s client / 580 s record), audit log, push seam.
 */
export type { PermissionBroker } from "../interfaces";
export {
  AUDIT_FILE_NAME,
  type AuditActor,
  type AuditEntry,
  type AuditLog,
  auditPath,
  createFileAuditLog,
  MemoryAuditLog,
  redact,
} from "./audit";
export {
  type BrokerRequestInput,
  type CancelMatch,
  createPermissionBroker,
  DaemonPermissionBroker,
  type HookPermissionBroker,
  hookOutputFor,
  type PermissionBrokerDeps,
  type TimerApi,
} from "./broker";
export { inputDigest, newPermissionId, sanitizeLine, summarize } from "./digest";
export { firePush, noopPusher, type Pusher, RecordingPusher } from "./push";
