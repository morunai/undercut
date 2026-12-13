import { describe, expect, test } from "bun:test";
import { ROUTES, routePath } from "../src";

describe("routes", () => {
  test("covers SPEC §4.7 plus health and hook ingest", () => {
    const pairs = Object.values(ROUTES).map((r) => `${r.method} ${r.path}`);
    expect(pairs).toEqual(
      expect.arrayContaining([
        "GET /v1/state",
        "GET /v1/events",
        "POST /v1/threads",
        "POST /v1/threads/:id/prompt",
        "POST /v1/threads/:id/fork",
        "POST /v1/permissions/:id",
        "DELETE /v1/threads/:id",
        "POST /v1/hooks",
        "GET /v1/health",
        "POST /v1/projects",
        "PATCH /v1/threads/:id",
        "POST /v1/threads/:id/open",
      ]),
    );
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
