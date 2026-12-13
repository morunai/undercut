import { describe, expect, test } from "bun:test";
import { CcxError } from "../errors";
import { Router } from "./router";
import { readJson, validateBody, warmValidators } from "./validate";

const h = () => new Response();

describe("Router", () => {
  const r = new Router<null>()
    .add("GET", "/v1/state", h)
    .add("POST", "/v1/threads/:id/prompt", h)
    .add("DELETE", "/v1/threads/:id", h);

  test("matches fixed and param segments", () => {
    expect(r.resolve("GET", "/v1/state").kind).toBe("match");
    const m = r.resolve("POST", "/v1/threads/thr_01ab-c/prompt");
    expect(m.kind === "match" && m.match.params).toEqual({ id: "thr_01ab-c" });
  });

  test("405 lists allowed methods; 404 otherwise", () => {
    expect(r.resolve("POST", "/v1/state")).toEqual({ kind: "method_not_allowed", allow: ["GET"] });
    expect(r.resolve("GET", "/v1/threads/x/nope").kind).toBe("not_found");
    expect(r.resolve("GET", "/v1//state").kind).toBe("not_found");
    expect(r.resolve("GET", "v1/state").kind).toBe("not_found");
  });

  test("params must be short [A-Za-z0-9_-] after decoding", () => {
    for (const bad of ["a.b", "a%2Fb", "a%3Ab", "%E0%A4%A", "a%20b", "x".repeat(129), "%2e%2e"]) {
      expect(r.resolve("DELETE", `/v1/threads/${bad}`).kind, bad).toBe("not_found");
    }
    expect(r.resolve("DELETE", `/v1/threads/${"x".repeat(128)}`).kind).toBe("match");
  });
});

describe("validate", () => {
  test("validators compile against the protocol schemas", () => {
    expect(() => warmValidators()).not.toThrow();
  });

  test("accepts valid bodies and names the offending field", () => {
    expect(validateBody("PromptRequest", { text: "x" })).toEqual({ text: "x" });
    try {
      validateBody("PromptRequest", { text: 1, extra: true });
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(CcxError);
      expect((err as CcxError).code).toBe("bad_request");
      expect((err as CcxError).message).toContain("/text");
      expect((err as CcxError).message).toContain('unknown property "extra"');
    }
  });

  test("readJson: empty body is {}, caps size, requires JSON content-type", async () => {
    const req = (body: string, ct = "application/json") =>
      new Request("http://127.0.0.1/", { method: "POST", body, headers: { "content-type": ct } });
    expect(await readJson(req(""))).toEqual({});
    expect(await readJson(req('{"a":1}', "application/json; charset=utf-8"))).toEqual({ a: 1 });
    await expect(readJson(req('{"a":1}', "text/plain"))).rejects.toThrow(/content-type/);
    await expect(readJson(req("x".repeat(20)), 10)).rejects.toThrow(/exceeds/);
    await expect(readJson(req("{"))).rejects.toThrow(/not valid JSON/);
  });
});
