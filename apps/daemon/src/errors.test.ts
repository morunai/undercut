import { describe, expect, test } from "bun:test";
import { CcxError, notImplemented, toCcxError } from "./errors";

describe("CcxError", () => {
  test("maps codes to HTTP status and ErrorResponse", () => {
    const e = new CcxError("branch_unmerged", "branch ccx/x is not merged");
    expect(e.status).toBe(409);
    expect(e.toResponse()).toEqual({ error: { code: "branch_unmerged", message: "branch ccx/x is not merged" } });
    expect(new CcxError("unauthorized", "").status).toBe(401);
    expect(new CcxError("not_found", "").status).toBe(404);
    expect(e).toBeInstanceOf(Error);
  });

  test("toCcxError wraps unknown errors as internal and passes CcxError through", () => {
    const original = new CcxError("conflict", "dup");
    expect(toCcxError(original)).toBe(original);
    const wrapped = toCcxError(new TypeError("bad"));
    expect(wrapped.code).toBe("internal");
    expect(wrapped.message).toBe("bad");
    expect(toCcxError("str").message).toBe("str");
  });

  test("notImplemented is a 501", () => {
    expect(notImplemented("recovery").status).toBe(501);
  });
});
