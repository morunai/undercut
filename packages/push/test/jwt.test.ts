import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ProviderTokenManager, loadSigningKey, signProviderToken } from "../src/jwt.ts";
import { verifyEs256 } from "./helpers/jwt-verify.ts";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const MIN = 60_000;

describe("signProviderToken", () => {
  test("ES256 header, iss/iat claims, valid raw r||s signature", async () => {
    const jwt = signProviderToken(loadSigningKey(pem), "ABC123DEFG", "TEAM123456", 1_700_000_000);
    const d = await verifyEs256(jwt, publicKey);
    expect(d.header).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(d.claims).toEqual({ iss: "TEAM123456", iat: 1_700_000_000 });
    expect(d.signatureBytes).toBe(64);
    expect(d.signatureValid).toBe(true);
    expect(jwt).not.toContain("="); // base64url, unpadded
  });

  test("signature does not verify with a different key", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
    const jwt = signProviderToken(loadSigningKey(pem), "ABC123DEFG", "TEAM123456", 1);
    expect((await verifyEs256(jwt, other)).signatureValid).toBe(false);
  });
});

describe("loadSigningKey", () => {
  test("rejects garbage without echoing it", () => {
    expect(() => loadSigningKey("-----BEGIN PRIVATE KEY-----\nSECRETSTUFF\n-----END PRIVATE KEY-----")).toThrow(/not a valid PEM/);
    try {
      loadSigningKey("SECRETSTUFF");
    } catch (e) {
      expect(String(e)).not.toContain("SECRETSTUFF");
    }
  });

  test("rejects non-P-256 keys", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" });
    expect(() => loadSigningKey(p384)).toThrow(/P-256/);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    expect(() => loadSigningKey(rsa)).toThrow(/EC private key/);
  });
});

describe("ProviderTokenManager", () => {
  function manager(start = 1_700_000_000_000) {
    let t = start;
    const m = new ProviderTokenManager({ key: pem, keyId: "ABC123DEFG", teamId: "TEAM123456", now: () => t });
    return { m, advance: (ms: number) => (t += ms), now: () => t };
  }

  test("caches the token and refreshes after 50 minutes", async () => {
    const { m, advance } = manager();
    const first = m.get();
    advance(49 * MIN);
    expect(m.get()).toBe(first);
    advance(1 * MIN);
    const second = m.get();
    expect(second).not.toBe(first);
    const d = await verifyEs256(second, publicKey);
    expect(d.claims.iat).toBe(Math.floor((1_700_000_000_000 + 50 * MIN) / 1000));
    expect(d.signatureValid).toBe(true);
  });

  test("never hands out a token at or beyond 60 minutes old", () => {
    const { m, advance } = manager();
    let refreshes = 0;
    let current = m.get();
    for (let i = 0; i < 200; i++) {
      advance(7 * MIN + 13_000);
      const t = m.get();
      if (t !== current) {
        current = t;
        refreshes++;
      }
      expect(m.ageMs()).toBeLessThan(60 * MIN);
    }
    // ~1450 simulated minutes / one refresh per ~50-57 min
    expect(refreshes).toBeGreaterThan(20);
  });

  test("forceRefresh is refused within 20 minutes of the last mint", () => {
    const { m, advance } = manager();
    const first = m.get();
    advance(19 * MIN);
    expect(m.forceRefresh()).toBe(false);
    expect(m.get()).toBe(first);
    advance(1 * MIN);
    expect(m.forceRefresh()).toBe(true);
    expect(m.get()).not.toBe(first);
    expect(m.ageMs()).toBe(0);
  });

  test("forceRefresh with no token mints one", () => {
    const { m } = manager();
    expect(m.forceRefresh()).toBe(true);
    expect(m.ageMs()).toBe(0);
  });

  test("clock going backwards re-mints instead of reusing a future-dated token", () => {
    const { m, advance } = manager();
    const first = m.get();
    advance(-5 * MIN);
    expect(m.get()).not.toBe(first);
  });
});
