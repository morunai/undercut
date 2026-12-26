/**
 * What happens to every text that goes into a handoff: secrets out, control characters out, cut by bytes, quoted. Pure.
 */
import { stripControl } from "../text";

export const REMOVED = "[removed]";

export const bytes = (text: string): number => Buffer.byteLength(text);

// --- secrets ---------------------------------------------------------------------------------

/** Keys that show what they are. */
const TOKENS = [
  // Up to the end of the text when the end line was cut off.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
];

/** Keeps the first group. */
const PLACES = [
  /(\b(?:bearer|basic)\s+)(?=[^\s"']{0,200}\d)[A-Za-z0-9._~+/=-]{12,}/gi,
  /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'<>]{0,200}:)(?!\$)[^\s/@"'<>]{1,500}(?=@)/gi,
  /(\bcurl\b[^\n]{0,500}?\s(?:-u|--user)[ =]?["']?[^\s:"']{1,200}:)(?!\$)[^\s"']{1,500}/g,
];

const NAME =
  "(?:password|passwd|passwort|passphrase|mật khẩu|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|pwd)";
/** `DB_PASSWORD=…`, `"apiKey": "…"`, `password: …`, `--token …`, `mật khẩu là …`. */
const NAMED = new RegExp(
  `(--[\\w-]{0,40}${NAME}[ =]|${NAME}["']?(?:[ \\t]{0,3}[:=][ \\t]{0,3}|[ \\t](?:is|là|ist)[ \\t]))` +
    `(?:"([^"\\n]{1,500})"|'([^'\\n]{1,500})'|([^\\s"',;]{1,500}))`,
  "gi",
);
/** A type, a variable or a placeholder. */
const NO_VALUE =
  /^(?:string|number|boolean|bool|str|int|any|unknown|null|nil|none|undefined|true|false|required|optional|missing|invalid|expired|empty|wrong|text|varchar)\b|^[$<{*]/i;
/** Code, without quotes: a call, a path, `req.body.password`, `newToken`. */
const CODE = /\(|^[[/&!]|^[a-z_]\w*(?:\??\.\w+)+\)*$|^\w*(?:password|token|secret|key)\)*$/i;

function isSecret(before: string, bare: string): boolean {
  if (CODE.test(bare)) return false;
  // `TOKEN=word` and `--token word` have a value; "the token: a word" and `token = word` are prose and code.
  if (before.startsWith("--") || before.endsWith("=")) return true;
  const word = bare.replace(/[.:!?)\]}]+$/, "");
  return word.length >= 4 && /[^\p{L}]/u.test(word);
}

/**
 * Text without the secrets that can be told by their shape. A best effort: better a word too many than a password, but
 * code (`token: string`, `password = req.body.password`) and prose stay readable.
 */
export function redact(text: string): string {
  let out = text;
  for (const token of TOKENS) out = out.replace(token, REMOVED);
  for (const place of PLACES) out = out.replace(place, `$1${REMOVED}`);
  return out.replace(NAMED, (all, before: string, double?: string, single?: string, bare?: string) => {
    const value = double ?? single ?? bare ?? "";
    if (value.startsWith(REMOVED) || NO_VALUE.test(value)) return all;
    if (bare !== undefined && !isSecret(before, bare)) return all;
    const mark = double !== undefined ? '"' : single !== undefined ? "'" : "";
    return `${before}${mark}${REMOVED}${mark}`;
  });
}

// --- cleaning --------------------------------------------------------------------------------

/** Without what only a terminal understands: control characters, and what a progress bar wrote over. */
export function tidy(text: string): string {
  let lines = text.replace(/\r\n/g, "\n");
  if (lines.includes("\r")) {
    const last = (line: string) => line.slice(line.replace(/\r+$/, "").lastIndexOf("\r") + 1).replace(/\r+$/, "");
    lines = lines.split("\n").map(last).join("\n");
  }
  // Half a character, left by a cut elsewhere.
  return stripControl(lines)
    .replace(/\p{Surrogate}/gu, "")
    .replace(/^\n+/, "")
    .trimEnd();
}

// --- cutting ---------------------------------------------------------------------------------

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The start of the character a person sees at `index` (a flag, a letter with its marks); `after`: of the next one. */
function boundary(text: string, index: number, after: boolean): number {
  if (index <= 0 || index >= text.length) return index;
  const from = Math.max(0, index - 64);
  const at = graphemes.segment(text.slice(from, index + 64)).containing(index - from);
  if (!at || at.index + from === index) return index;
  return from + at.index + (after ? at.segment.length : 0);
}

/** How many UTF-16 units of `text` fit into `max` bytes, from its start or its end. */
function fitting(text: string, max: number, fromEnd: boolean): number {
  let used = 0;
  let n = 0;
  while (n < text.length) {
    const code = text.codePointAt(fromEnd ? text.length - 1 - n : n) as number;
    // From the end the second half of a pair comes first: both count four bytes, together.
    const pair = code > 0xffff || (code >= 0xdc00 && code <= 0xdfff);
    used += pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (used > max) break;
    n += pair ? 2 : 1;
  }
  return n;
}

/** The start of a text, at most `max` bytes; ends with a line when one ends near. */
export function head(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const out = text.slice(0, boundary(text, fitting(text, max, false), false));
  const line = out.lastIndexOf("\n");
  return line >= out.length - 200 && line > out.length / 2 ? out.slice(0, line) : out;
}

/** The end of a text, at most `max` bytes; begins with a line when one begins near. */
export function tail(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const out = text.slice(boundary(text, text.length - fitting(text, max, true), true));
  const line = out.indexOf("\n");
  return line >= 0 && line < 200 && line < out.length / 2 ? out.slice(line + 1) : out;
}

const MARK_MAX = 40;

/** At most `max` bytes: cut in the middle, with a mark that says how much is gone. The end is where a question is. */
export function cut(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const room = Math.max(0, max - MARK_MAX);
  const start = head(text, Math.floor(room / 2)).trimEnd();
  const end = tail(text.slice(start.length), room - bytes(start)).trimStart();
  const gone = bytes(text) - bytes(start) - bytes(end);
  return `${start}\n[… ${gone < 1000 ? `${gone} bytes` : `${(gone / 1000).toFixed(1)} KB`} left out …]\n${end}`;
}

/** Every line behind `> `, at most `max` bytes with that. */
export function quote(text: string, max: number): string {
  let room = max;
  for (;;) {
    const out = cut(text, room).replace(/^/gm, "> ").replace(/^> $/gm, ">");
    const over = bytes(out) - max;
    if (over <= 0 || room <= 0) return out;
    room = Math.max(0, room - Math.max(over, Math.ceil(room / 20)));
  }
}
