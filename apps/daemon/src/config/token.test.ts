import { describe, expect, test } from "bun:test";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { ensureToken, generateToken } from "./token";

const mode = (p: string) => statSync(p).mode & 0o777;

describe("token", () => {
  test("generateToken is 43-char base64url and unique", () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
  });

  test("ensureToken creates a 0600 file on first run and is stable afterwards", () => {
    const path = join(tempDir(), "token");
    const first = ensureToken(path);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mode(path)).toBe(0o600);
    expect(ensureToken(path)).toBe(first);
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
