import type { HookEventName, ThreadStatus } from "@ccx/protocol";

/**
 * Thread status implied by a hook event alone (SPEC §4.2). `Stop` maps to `idle`; deciding `done`
 * needs more context and is left to ThreadService. undefined = the hook does not change status.
 */
const HOOK_STATUS: Partial<Record<HookEventName, ThreadStatus>> = {
  UserPromptSubmit: "working",
  Notification: "needs_input",
  PermissionRequest: "needs_input",
  Stop: "idle",
};

export function statusForHook(hook: HookEventName): ThreadStatus | undefined {
  return HOOK_STATUS[hook];
}
