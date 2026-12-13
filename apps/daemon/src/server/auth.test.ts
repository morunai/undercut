import { describe, expect, test } from "bun:test";
import { bearerFromHeader, bearerFromWsProtocol, constantTimeEqual, isAuthorized } from "./auth";

const TOKEN = "a".repeat(43);
const req = (headers: Record<string, string>, url = "http://127.0.0.1/v1/state") => new Request(url, { headers });

describe("auth", () => {
  test("constantTimeEqual", () => {
    expect(constantTimeEqual(TOKEN, TOKEN)).toBe(true);
    expect(constantTimeEqual(TOKEN, `${TOKEN}a`)).toBe(false);
    expect(constantTimeEqual(TOKEN, "b".repeat(43))).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });

  test("bearerFromHeader parses the scheme case-insensitively", () => {
    expect(bearerFromHeader(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerFromHeader(`bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerFromHeader(`Basic ${TOKEN}`)).toBeUndefined();
    expect(bearerFromHeader("Bearer")).toBeUndefined();
    expect(bearerFromHeader(`Bearer ${TOKEN} extra`)).toBeUndefined();
    expect(bearerFromHeader(null)).toBeUndefined();
  });

  test("bearerFromWsProtocol finds the ccx.bearer subprotocol", () => {
    expect(bearerFromWsProtocol(`json, ccx.bearer.${TOKEN}`)).toBe(TOKEN);
    expect(bearerFromWsProtocol("json")).toBeUndefined();
  });

  test("isAuthorized accepts the header and rejects everything else", () => {
    expect(isAuthorized(req({ authorization: `Bearer ${TOKEN}` }), TOKEN)).toBe(true);
    expect(isAuthorized(req({ authorization: "Bearer wrong" }), TOKEN)).toBe(false);
    expect(isAuthorized(req({}), TOKEN)).toBe(false);
    expect(isAuthorized(req({}, `http://127.0.0.1/v1/state?token=${TOKEN}`), TOKEN)).toBe(false);
    expect(isAuthorized(req({ authorization: "Bearer " }), "")).toBe(false);
  });

  test("WS subprotocol token only counts on an upgrade request", () => {
    const proto = { "sec-websocket-protocol": `ccx.bearer.${TOKEN}` };
    expect(isAuthorized(req({ ...proto, upgrade: "websocket" }), TOKEN)).toBe(true);
    expect(isAuthorized(req(proto), TOKEN)).toBe(false);
    expect(isAuthorized(req({ "sec-websocket-protocol": "ccx.bearer.nope", upgrade: "websocket" }), TOKEN)).toBe(false);
  });
});
