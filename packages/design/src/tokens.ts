/**
 * Loads packages/design/tokens.json (W3C DTCG draft), flattens it into a path-indexed map and resolves aliases.
 * Shared by the generators (scripts/gen.ts) and the tests (contrast rules, enum coverage).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DESIGN_DIR = join(import.meta.dir, "..");
export const REPO_ROOT = join(DESIGN_DIR, "..", "..");
export const TOKENS_FILE = join(DESIGN_DIR, "tokens.json");

export type TokenType =
  "color" | "dimension" | "duration" | "cubicBezier" | "number" | "fontFamily" | "fontWeight" | "typography" | "shadow";

export interface Dimension {
  value: number;
  unit: string;
}

export interface ShadowLayer {
  color: string;
  offsetX: Dimension;
  offsetY: Dimension;
  blur: Dimension;
  spread: Dimension;
  inset?: boolean;
}

export interface Token {
  /** Path segments, e.g. ["color", "surface", "base"]. */
  path: string[];
  /** Dotted path, e.g. "color.surface.base". */
  id: string;
  type: TokenType;
  /** Raw `$value`, aliases unresolved. */
  raw: unknown;
  description?: string;
  extensions?: Record<string, unknown>;
}

export interface StatusAliases {
  thread: Record<string, string>;
  agent: Record<string, string>;
  permission: Record<string, string>;
  priority: string[];
}

export interface TokenSet {
  tokens: Token[];
  byId: Map<string, Token>;
  statusAliases: StatusAliases;
  /** `$description` of groups, keyed by dotted path. */
  groupDescriptions: Map<string, string>;
  /** `$extensions` of groups, keyed by dotted path. */
  groupExtensions: Map<string, Record<string, unknown>>;
}

const TOKEN_TYPES = new Set<TokenType>([
  "color",
  "dimension",
  "duration",
  "cubicBezier",
  "number",
  "fontFamily",
  "fontWeight",
  "typography",
  "shadow",
]);

const ALIAS = /^\{([a-z0-9.-]+)\}$/;

export function aliasTarget(value: unknown): string | undefined {
  return typeof value === "string" ? ALIAS.exec(value)?.[1] : undefined;
}

export function loadTokens(file = TOKENS_FILE): TokenSet {
  const root = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const tokens: Token[] = [];
  const groupDescriptions = new Map<string, string>();
  const groupExtensions = new Map<string, Record<string, unknown>>();

  const walk = (node: Record<string, unknown>, path: string[], inheritedType?: TokenType) => {
    const groupType = (node.$type as TokenType | undefined) ?? inheritedType;
    if ("$value" in node) {
      if (!groupType || !TOKEN_TYPES.has(groupType)) throw new Error(`${path.join(".")}: unknown $type ${groupType}`);
      tokens.push({
        path,
        id: path.join("."),
        type: groupType,
        raw: node.$value,
        ...(typeof node.$description === "string" ? { description: node.$description } : {}),
        ...(node.$extensions ? { extensions: node.$extensions as Record<string, unknown> } : {}),
      });
      return;
    }
    if (path.length > 0) {
      if (typeof node.$description === "string") groupDescriptions.set(path.join("."), node.$description);
      if (node.$extensions) groupExtensions.set(path.join("."), node.$extensions as Record<string, unknown>);
    }
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith("$")) continue;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(key))
        throw new Error(`${[...path, key].join(".")}: keys must be lowercase kebab-case`);
      if (child && typeof child === "object" && !Array.isArray(child)) {
        walk(child as Record<string, unknown>, [...path, key], groupType);
      }
    }
  };
  walk(root, []);

  const byId = new Map(tokens.map((t) => [t.id, t]));
  const ext = (root.$extensions as { ccx?: { "status-aliases"?: StatusAliases } } | undefined)?.ccx;
  const statusAliases = ext?.["status-aliases"];
  if (!statusAliases) throw new Error("tokens.json: $extensions.ccx.status-aliases missing");

  const set: TokenSet = { tokens, byId, statusAliases, groupDescriptions, groupExtensions };
  for (const t of tokens) resolve(set, t.id); // fail fast on dangling or cyclic aliases
  return set;
}

/** Fully resolved value of a token (aliases followed, composite fields resolved). */
export function resolve(set: TokenSet, id: string, seen: string[] = []): unknown {
  if (seen.includes(id)) throw new Error(`alias cycle: ${[...seen, id].join(" -> ")}`);
  const token = set.byId.get(id);
  if (!token) throw new Error(`unknown token ${id}${seen.length ? ` (referenced from ${seen.at(-1)})` : ""}`);
  return resolveRaw(set, token.raw, [...seen, id]);
}

function resolveRaw(set: TokenSet, raw: unknown, seen: string[]): unknown {
  const target = aliasTarget(raw);
  if (target) return resolve(set, target, seen);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ("value" in obj && "unit" in obj) return obj; // dimension / duration
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveRaw(set, v, seen)]));
  }
  return raw;
}

export function tokensUnder(set: TokenSet, prefix: string): Token[] {
  return set.tokens.filter((t) => t.id === prefix || t.id.startsWith(`${prefix}.`));
}

export function color(set: TokenSet, id: string): string {
  const v = resolve(set, id);
  if (typeof v !== "string" || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(v))
    throw new Error(`${id}: not a lowercase hex colour`);
  return v;
}

/** The colour on the iPhone: `$extensions.ccx.ios` where a token (or the one it aliases) has it, else `color`. */
export function iosColor(set: TokenSet, id: string): string {
  const token = set.byId.get(id);
  const own = (token?.extensions?.ccx as { ios?: string } | undefined)?.ios;
  if (own !== undefined) {
    if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(own)) throw new Error(`${id}: ios is not a lowercase hex colour`);
    return own;
  }
  const target = aliasTarget(token?.raw);
  return target ? iosColor(set, target) : color(set, id);
}

export function dimension(set: TokenSet, id: string): Dimension {
  return resolve(set, id) as Dimension;
}

// ── Naming ───────────────────────────────────────────────────────────────────

/** "needs-input" / "needs_input" / "bright-black" → "needsInput" / "brightBlack". */
export function camel(parts: string[]): string {
  const words = parts.flatMap((p) => p.split(/[-_]/)).filter(Boolean);
  return words.map((w, i) => (i === 0 ? w : w[0]?.toUpperCase() + w.slice(1))).join("");
}

export function pascal(parts: string[]): string {
  const c = camel(parts);
  return c[0]?.toUpperCase() + c.slice(1);
}

// ── Colour maths (WCAG 2.x) ──────────────────────────────────────────────────

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseHex(hex: string): Rgba {
  const h = hex.replace("#", "");
  const n = (i: number) => Number.parseInt(h.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
}

/** Composites `top` (with alpha) over an opaque `bottom`. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, b: number) => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

function luminance(c: Rgba): number {
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

/** WCAG contrast ratio of two opaque colours. */
export function contrast(a: Rgba, b: Rgba): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (l1 + 0.05) / (l2 + 0.05);
}

// ── Protocol enums ───────────────────────────────────────────────────────────

const PROTOCOL_SCHEMA = join(REPO_ROOT, "packages", "protocol", "schema");

/** Status enums the aliases must cover, read from packages/protocol/schema. */
export function protocolStatusEnums(): Record<"thread" | "agent" | "permission", string[]> {
  const read = (file: string, def: string): string[] => {
    const schema = JSON.parse(readFileSync(join(PROTOCOL_SCHEMA, file), "utf8")) as {
      $defs?: Record<string, { enum?: string[] }>;
    };
    const values = schema.$defs?.[def]?.enum;
    if (!values) throw new Error(`${file}: $defs.${def}.enum not found`);
    return values;
  };
  return {
    thread: read("thread.schema.json", "ThreadStatus"),
    agent: read("agent.schema.json", "AgentStatus"),
    permission: read("permission-request.schema.json", "PermissionStatus"),
  };
}

/** Status keys (`color.status.<key>`), in token order. */
export function statusKeys(set: TokenSet): string[] {
  const keys: string[] = [];
  for (const t of tokensUnder(set, "color.status")) {
    const key = t.path[2];
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Throws unless every protocol status value maps to an existing status key and priority lists every key once. */
export function checkStatusAliases(set: TokenSet): void {
  const keys = new Set(statusKeys(set));
  const enums = protocolStatusEnums();
  const problems: string[] = [];
  for (const kind of ["thread", "agent", "permission"] as const) {
    const aliases = set.statusAliases[kind];
    for (const value of enums[kind]) {
      const key = aliases[value];
      if (!key) problems.push(`${kind}.${value} has no status alias`);
      else if (!keys.has(key)) problems.push(`${kind}.${value} -> ${key}: no color.status.${key}`);
    }
    for (const value of Object.keys(aliases)) {
      if (!enums[kind].includes(value)) problems.push(`${kind}.${value} is not in the protocol enum`);
    }
  }
  const priority = set.statusAliases.priority;
  if (
    priority.length !== keys.size ||
    !priority.every((k) => keys.has(k)) ||
    new Set(priority).size !== priority.length
  ) {
    problems.push(`priority must list every status key once: ${[...keys].join(", ")}`);
  }
  if (problems.length) throw new Error(`tokens.json status-aliases:\n  ${problems.join("\n  ")}`);
}

export interface Glyph {
  lucide: string;
  sfSymbol: string;
  shape: string;
}

export function statusGlyph(set: TokenSet, key: string): Glyph {
  const ext = set.groupExtensions.get(`color.status.${key}`) as { ccx?: { glyph?: Glyph } } | undefined;
  const glyph = ext?.ccx?.glyph;
  if (!glyph) throw new Error(`color.status.${key}: $extensions.ccx.glyph missing`);
  return glyph;
}
