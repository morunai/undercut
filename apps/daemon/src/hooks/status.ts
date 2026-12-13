import type { HookEventName, ThreadStatus } from "@ccx/protocol";

/**
 * Thread status an event implies on its own (ADR 0001 §3.4 table, Q4, Q8). The ingest refines it:
 * Notification only for `permission_prompt` (backup), SessionEnd not for /clear or /branch, synthetic
 * UserPromptSubmit only from idle, and `done` (user-set) is never derived. undefined = no change.
 */
const HOOK_STATUS: Partial<Record<HookEventName, ThreadStatus>> = {
  UserPromptSubmit: "working",
  Notification: "needs_input",
  PermissionRequest: "needs_input",
  Stop: "idle",
  SessionEnd: "exited",
};

export function statusForHook(hook: HookEventName): ThreadStatus | undefined {
  return HOOK_STATUS[hook];
}
