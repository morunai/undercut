/**
 * Push seam (SPEC §6, Q4, ADR 0002 D20 / H7). packages/push implements it later; the daemon wires the
 * no-op until then. Implementations decide the APNs payload (H7: ids only, the NSE fetches details).
 * Calls are fire-and-forget: a slow or failing pusher never delays a hook or a decision.
 */
import type { PermissionRequest, Thread } from "@ccx/protocol";

export interface Pusher {
  /** A permission card for a managed thread (never for unmanaged sessions, Q6). */
  permissionRequested(permission: PermissionRequest, thread: Thread): void | Promise<void>;
  /** The request left `pending`: withdraw the card / notification. */
  permissionResolved(permission: PermissionRequest): void | Promise<void>;
  /** Backup signal (Notification `permission_prompt`) when no permission card is pending (Q4). */
  needsInput(thread: Thread, reason: "permission_prompt"): void | Promise<void>;
}

export const noopPusher: Pusher = {
  permissionRequested() {},
  permissionResolved() {},
  needsInput() {},
};

/** Recording pusher for tests. */
export class RecordingPusher implements Pusher {
  readonly calls: { kind: "requested" | "resolved" | "needs_input"; id: string }[] = [];

  permissionRequested(permission: PermissionRequest): void {
    this.calls.push({ kind: "requested", id: permission.id });
  }

  permissionResolved(permission: PermissionRequest): void {
    this.calls.push({ kind: "resolved", id: permission.id });
  }

  needsInput(thread: Thread): void {
    this.calls.push({ kind: "needs_input", id: thread.id });
  }
}

/** Run a pusher call without letting it throw or reject into the caller. */
export function firePush(fn: () => void | Promise<void>, log?: (message: string, err?: unknown) => void): void {
  try {
    const r = fn();
    if (r && typeof (r as Promise<void>).catch === "function") {
      (r as Promise<void>).catch((err) => log?.("push failed", err));
    }
  } catch (err) {
    log?.("push failed", err);
  }
}
