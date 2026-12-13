import { expect, test } from "bun:test";
import { statusForHook } from "./status";

test("hook -> thread status (SPEC §4.2)", () => {
  expect(statusForHook("UserPromptSubmit")).toBe("working");
  expect(statusForHook("Notification")).toBe("needs_input");
  expect(statusForHook("PermissionRequest")).toBe("needs_input");
  expect(statusForHook("Stop")).toBe("idle");
  expect(statusForHook("SessionStart")).toBeUndefined();
  expect(statusForHook("PreToolUse")).toBeUndefined();
  expect(statusForHook("Statusline")).toBeUndefined();
});
