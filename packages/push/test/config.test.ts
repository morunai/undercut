import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadApnsConfig, resolveCcxHome, validateApnsConfig } from "../src/config.ts";
import { ApnsSender, DisabledSender, createPushSender } from "../src/sender.ts";
import type { Logger } from "../src/types.ts";

const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const valid = { keyPath: "AuthKey_ABC123DEFG.p8", keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "dev.example.ccx", environment: "development" };

function recordingLogger() {
  const lines: Array<[string, string]> = [];
  const logger: Logger = {
    info: (m) => lines.push(["info", m]),
    warn: (m) => lines.push(["warn", m]),
    error: (m) => lines.push(["error", m]),
  };
  return { lines, logger };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ccx-push-cfg-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function writeConfig(cfg: unknown, keyName = "AuthKey_ABC123DEFG.p8", key = pem) {
  writeFileSync(join(home, "apns.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
  writeFileSync(join(home, keyName), key, { mode: 0o600 });
}

describe("loadApnsConfig", () => {
  test("missing file → missing:true", () => {
    const r = loadApnsConfig(home);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toBe(true);
  });

  test("valid config with key relative to CCX_HOME", () => {
    writeConfig(valid);
    const r = loadApnsConfig(home);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.config.keyPath).toBe(join(home, "AuthKey_ABC123DEFG.p8"));
      expect(r.config.environment).toBe("development");
      expect(r.warnings).toEqual([]);
    }
  });

  test("absolute keyPath", () => {
    const keyDir = join(home, "keys");
    mkdirSync(keyDir);
    writeFileSync(join(keyDir, "k.p8"), pem, { mode: 0o600 });
    writeFileSync(join(home, "apns.json"), JSON.stringify({ ...valid, keyPath: join(keyDir, "k.p8") }));
    expect(loadApnsConfig(home).ok).toBe(true);
  });

  test("warns about a world-readable key", () => {
    writeConfig(valid);
    chmodSync(join(home, "AuthKey_ABC123DEFG.p8"), 0o644);
    const r = loadApnsConfig(home);
    expect(r.ok && r.warnings.length).toBe(1);
  });

  test.each([
    ["not json", "{nope", /not valid JSON/],
    ["array", [], /JSON object/],
    ["missing teamId", { ...valid, teamId: undefined }, /teamId/],
    ["bad keyId", { ...valid, keyId: "abc" }, /keyId/],
    ["bad env", { ...valid, environment: "staging" }, /environment/],
    ["bad bundle", { ...valid, bundleId: "nodots" }, /bundleId/],
    ["bad transport", { ...valid, transport: "http1" }, /transport/],
    ["bad endpoint", { ...valid, endpoint: "http://x" }, /endpoint/],
  ])("invalid: %s", (_name, cfg, re) => {
    writeConfig(cfg);
    const r = loadApnsConfig(home);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing).toBe(false);
      expect(r.reason).toMatch(re);
    }
  });

  test("missing key file", () => {
    writeFileSync(join(home, "apns.json"), JSON.stringify(valid));
    const r = loadApnsConfig(home);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/cannot read APNs key/);
  });

  test("garbage key never leaks into the reason", () => {
    writeConfig(valid, "AuthKey_ABC123DEFG.p8", "-----BEGIN PRIVATE KEY-----\nTOPSECRETBYTES\n-----END PRIVATE KEY-----\n");
    const r = loadApnsConfig(home);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toContain("TOPSECRET");
  });

  test("validateApnsConfig keeps optional fields", () => {
    expect(validateApnsConfig({ ...valid, transport: "curl", endpoint: "https://127.0.0.1:8443" })).toMatchObject({
      transport: "curl",
      endpoint: "https://127.0.0.1:8443",
    });
  });
});

describe("resolveCcxHome", () => {
  test("uses CCX_HOME, expands ~, falls back to ~/.ccx", () => {
    expect(resolveCcxHome({ CCX_HOME: "/tmp/x" })).toBe("/tmp/x");
    expect(resolveCcxHome({ CCX_HOME: "~/foo" })).toMatch(/\/foo$/);
    expect(resolveCcxHome({})).toMatch(/\.ccx$/);
  });
});

describe("createPushSender", () => {
  test("missing config → DisabledSender, logs once at info, sends are silent no-ops", async () => {
    const { lines, logger } = recordingLogger();
    const s = createPushSender({ env: { CCX_HOME: home }, logger });
    expect(s).toBeInstanceOf(DisabledSender);
    expect(s.enabled).toBe(false);
    expect(s.disabledReason).toMatch(/not found/);
    const r = await s.send("ab".repeat(32), { kind: "done", payload: {}, pushType: "alert", priority: 10 });
    expect(r).toMatchObject({ ok: false, skipped: "disabled", attempts: 0, dropDeviceToken: false });
    await s.sendMany(["a", "b"], { kind: "done", payload: {}, pushType: "alert", priority: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toBe("info");
  });

  test("invalid config → DisabledSender with a warning", () => {
    writeConfig({ ...valid, environment: "nope" });
    const { lines, logger } = recordingLogger();
    const s = createPushSender({ ccxHome: home, logger });
    expect(s.enabled).toBe(false);
    expect(lines).toEqual([["warn", expect.stringContaining("environment")]]);
  });

  test("valid config → ApnsSender pointed at the sandbox", async () => {
    writeConfig(valid);
    const { lines, logger } = recordingLogger();
    const s = createPushSender({ ccxHome: home, logger });
    expect(s).toBeInstanceOf(ApnsSender);
    expect((s as ApnsSender).origin).toBe("https://api.sandbox.push.apple.com");
    expect(lines.some(([, m]) => m.includes(pem.slice(30, 60)))).toBe(false);
    await s.close();
  });

  test("production environment → api.push.apple.com", async () => {
    writeConfig({ ...valid, environment: "production" });
    const s = createPushSender({ ccxHome: home, logger: recordingLogger().logger }) as ApnsSender;
    expect(s.origin).toBe("https://api.push.apple.com");
    await s.close();
  });
});
