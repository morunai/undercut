/**
 * Permission record helpers: input digest (ADR 0002 D15), ids with ≥ 128 random bits, and the
 * sanitized one-line summary shown on cards and pushes.
 */
import { createHash, getRandomValues } from "node:crypto";
import { canonicalJson } from "@ccx/protocol";

/** Lowercase hex SHA-256 of canonicalJson(toolInput) — what a decision must echo. */
export function inputDigest(toolInput: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(toolInput), "utf8").digest("hex");
}

/** Crockford base32, lowercase (same alphabet as ids.ts, so ID_PATTERN and the router accept it). */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** `prm_` + 26 base32 digits drawn from crypto.getRandomValues (130 random bits, 0002 D15). */
export function newPermissionId(random: (n: number) => Uint8Array = (n) => getRandomValues(new Uint8Array(n))): string {
  const bytes = random(26);
  let out = "prm_";
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_EXCEPT_TAB_LF = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** Bidi overrides/isolates and LRM/RLM: they can make a command read differently than it runs (C22). */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** One line, no control or bidi characters, at most `max` characters (ellipsis when cut). */
export function sanitizeLine(text: string, max: number): string {
  const line = text.replace(BIDI, "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, Math.max(0, max - 1))}…`;
}

/** Multi-line text (deny messages): drops control characters except \t and \n, and bidi controls. */
export function sanitizeText(text: string, max: number): string {
  const clean = text.replace(BIDI, "").replace(/\r\n?/g, "\n").replace(CONTROL_EXCEPT_TAB_LF, "");
  return clean.length <= max ? clean : clean.slice(0, max);
}

export const SUMMARY_MAX = 200;

const SUMMARY_FIELDS = [
  "command",
  "file_path",
  "notebook_path",
  "url",
  "pattern",
  "path",
  "description",
  "query",
  "prompt",
];

/** Card/push line: `Bash: touch x.txt`, `Edit: /repo/a.ts`, else the first known string field. */
export function summarize(toolName: string, toolInput: Record<string, unknown>): string {
  const name = sanitizeLine(toolName, 64);
  for (const key of SUMMARY_FIELDS) {
    const v = toolInput[key];
    if (typeof v === "string" && v.trim() !== "") return sanitizeLine(`${name}: ${v}`, SUMMARY_MAX);
  }
  return name;
}
