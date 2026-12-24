import { describe, expect, test } from "bun:test";
import {
  HOOK_EVENT_NAMES,
  HOOK_REGISTRATIONS,
  LIVE_TEXT_HOOK,
  PERMISSION_EXPIRY_MS,
  ROUTES,
  routePath,
  TURN_FAILED_HOOK,
} from "../src";

describe("routes", () => {
  test("covers SPEC §4.7 plus health and hook ingest", () => {
    const pairs = Object.values(ROUTES).map((r) => `${r.method} ${r.path}`);
    expect(pairs).toEqual(
      expect.arrayContaining([
        "GET /v1/state",
        "GET /v1/events",
        "POST /v1/threads",
        "POST /v1/threads/:id/prompt",
        "POST /v1/threads/:id/interrupt",
        "POST /v1/threads/:id/fork",
        "POST /v1/permissions/:id",
        "DELETE /v1/threads/:id",
        "POST /v1/hooks",
        "GET /v1/health",
        "POST /v1/projects",
        "PATCH /v1/threads/:id",
        "POST /v1/threads/:id/open",
        "POST /v1/threads/:id/trust",
        "GET /v1/threads/:id/transcript",
        "GET /v1/threads/:id/pty",
        "POST /v1/hooks/:event",
        "POST /v1/statusline",
        "GET /v1/lanes",
        "POST /v1/lanes/:id/shell",
        "GET /v1/lanes/:id/pty",
      ]),
    );
  });

  test("hook registrations cover every hook event except the statusline relay", () => {
    expect([...HOOK_REGISTRATIONS, LIVE_TEXT_HOOK, TURN_FAILED_HOOK].map((r) => r.event).sort()).toEqual(
      HOOK_EVENT_NAMES.filter((e) => e !== "Statusline").sort(),
    );
    const perm = HOOK_REGISTRATIONS.filter((r) => r.blocking);
    expect(perm).toEqual([{ event: "PermissionRequest", matcher: "*", timeoutSec: 600, blocking: true }]);
    expect(PERMISSION_EXPIRY_MS).toBeLessThan(600_000);
  });

  test("routePath fills and encodes params", () => {
    expect(routePath("prompt", { id: "thr_1" })).toBe("/v1/threads/thr_1/prompt");
    expect(routePath("decidePermission", { id: "a/b" })).toBe("/v1/permissions/a%2Fb");
    expect(routePath("state")).toBe("/v1/state");
  });

  test("routePath throws on a missing param", () => {
    expect(() => routePath("fork")).toThrow(/:id/);
  });
});
