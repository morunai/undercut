/**
 * Loads `$CCX_HOME/apns.json` (read-only; this package never writes it).
 *
 *   { "keyPath": "AuthKey_ABC123DEFG.p8", "keyId": "ABC123DEFG", "teamId": "TEAM123456",
 *     "bundleId": "dev.example.ccx", "environment": "development" }
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { KeyObject } from "node:crypto";
import { loadSigningKey } from "./jwt.ts";
import type { ApnsConfig } from "./types.ts";

export const APNS_CONFIG_FILENAME = "apns.json";

export type LoadConfigResult =
  | { ok: true; config: ApnsConfig; key: KeyObject; warnings: string[] }
  | { ok: false; missing: boolean; reason: string };

export function resolveCcxHome(env: Record<string, string | undefined> = process.env): string {
  const v = env.CCX_HOME;
  return v && v.trim() !== "" ? expandHome(v) : join(homedir(), ".ccx");
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

const ID_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Validate a parsed apns.json object. Returns an error string or the typed config. */
export function validateApnsConfig(raw: unknown): ApnsConfig | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "apns.json must be a JSON object";
  const o = raw as Record<string, unknown>;
  for (const f of ["keyPath", "keyId", "teamId", "bundleId", "environment"] as const) {
    if (typeof o[f] !== "string" || (o[f] as string).trim() === "") return `apns.json: "${f}" must be a non-empty string`;
  }
  const keyId = (o.keyId as string).trim();
  const teamId = (o.teamId as string).trim();
  const bundleId = (o.bundleId as string).trim();
  if (!ID_RE.test(keyId)) return `apns.json: "keyId" must be 10 uppercase letters/digits`;
  if (!ID_RE.test(teamId)) return `apns.json: "teamId" must be 10 uppercase letters/digits`;
  if (!BUNDLE_RE.test(bundleId)) return `apns.json: "bundleId" is not a valid bundle identifier`;
  if (o.environment !== "development" && o.environment !== "production") {
    return `apns.json: "environment" must be "development" or "production"`;
  }
  if (o.transport !== undefined && o.transport !== "http2" && o.transport !== "curl") {
    return `apns.json: "transport" must be "http2" or "curl"`;
  }
  if (o.endpoint !== undefined) {
    if (typeof o.endpoint !== "string" || !/^https:\/\/[^/\s]+$/.test(o.endpoint)) {
      return `apns.json: "endpoint" must look like https://host[:port]`;
    }
  }
  return {
    keyPath: o.keyPath as string,
    keyId,
    teamId,
    bundleId,
    environment: o.environment,
    ...(o.transport ? { transport: o.transport as ApnsConfig["transport"] } : {}),
    ...(o.endpoint ? { endpoint: o.endpoint as string } : {}),
  };
}

/** Load and validate apns.json and the referenced .p8 key. Never throws; never includes key material in errors. */
export function loadApnsConfig(ccxHome: string = resolveCcxHome()): LoadConfigResult {
  const file = join(ccxHome, APNS_CONFIG_FILENAME);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, missing: true, reason: `${file} not found` };
    return { ok: false, missing: false, reason: `cannot read ${file} (${code ?? "error"})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, missing: false, reason: `${file} is not valid JSON` };
  }
  const config = validateApnsConfig(raw);
  if (typeof config === "string") return { ok: false, missing: false, reason: config };

  const keyFile = isAbsolute(expandHome(config.keyPath)) ? expandHome(config.keyPath) : resolve(ccxHome, config.keyPath);
  const warnings: string[] = [];
  let pem: string;
  try {
    pem = readFileSync(keyFile, "utf8");
    const mode = statSync(keyFile).mode;
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      warnings.push(`APNs key ${keyFile} is readable by group/others (mode ${(mode & 0o777).toString(8)}); consider chmod 600`);
    }
  } catch (e) {
    return { ok: false, missing: false, reason: `cannot read APNs key ${keyFile} (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  }
  try {
    const key = loadSigningKey(pem);
    return { ok: true, config: { ...config, keyPath: keyFile }, key, warnings };
  } catch (e) {
    return { ok: false, missing: false, reason: `${(e as Error).message} (${keyFile})` };
  }
}
