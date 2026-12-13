import { describe, expect, test } from "bun:test";
import { chmodSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { redact } from "../permissions/audit";
import { tempDir } from "../testing";
import { ensureToken, generateToken } from "./token";

const mode = (p: string) => statSync(p).mode & 0o777;

describe("token", () => {
  test("generateToken is ccx_ + 43-char base64url (C7) and unique", () => {
    const a = generateToken();
    expect(a).toMatch(/^ccx_[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
  });

  test("ensureToken creates a 0600 file on first run and is stable afterwards", () => {
    const path = join(tempDir(), "token");
    const first = ensureToken(path);
    expect(first).toMatch(/^ccx_[A-Za-z0-9_-]{43}$/);
    expect(mode(path)).toBe(0o600);
    expect(ensureToken(path)).toBe(first);
    expect(readdirSync(dirname(path))).toEqual(["token"]); // no temp files left behind
  });

  test("the audit redactor recognises a generated token (C16)", () => {
    const t = generateToken();
    expect(redact(`leaked ${t} here`)).toBe("leaked <redacted> here");
  });

  test("ensureToken tightens loose permissions", () => {
    const path = join(tempDir(), "token");
    writeFileSync(path, `${"x".repeat(40)}\n`);
    chmodSync(path, 0o644);
    expect(ensureToken(path)).toBe("x".repeat(40));
    expect(mode(path)).toBe(0o600);
  });

  test("ensureToken rejects a malformed token file", () => {
    const path = join(tempDir(), "token");
    writeFileSync(path, "short", { mode: 0o600 });
    expect(() => ensureToken(path)).toThrow(/malformed/);
  });
});
