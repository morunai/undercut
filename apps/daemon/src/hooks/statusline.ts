/**
 * Statusline relay ingest (SPEC §4.4, ADR 0001 D35): every field is optional; the last known
 * `rate_limits` are kept when a sample omits them. `raw` is the unmodified stdin JSON (clients: statuslineForClients).
 */
import type { AgentLimit, Statusline } from "@ccx/protocol";
import { num, obj, type Payload, str } from "./payload";

function pct(v: number | undefined): number | undefined {
  return v === undefined ? undefined : Math.max(0, Math.min(100, v));
}

function nonNeg(v: number | undefined): number | undefined {
  return v === undefined || v < 0 ? undefined : v;
}

/** `resets_at` (epoch seconds) as epoch ms; a value already in ms is taken as is. */
function resetMs(v: number | undefined): number | undefined {
  if (v === undefined || !Number.isFinite(v) || v <= 0) return undefined;
  const ms = Math.round(v < 1e12 ? v * 1000 : v);
  return ms < 1e14 ? ms : undefined; // past year 5000: garbage, and not a whole number the app could decode
}

/**
 * Reset times of the rate-limit windows in a stored sample's `raw` (epoch ms). Read from `raw`, not stored in
 * columns of their own: no schema migration, so a build without this field still opens the database. Only the
 * windows the sample carries: a percentage carried over from an earlier sample has no reset time.
 */
export function limitResets(raw: Payload): { limit5hResetsAt?: number; limit7dResetsAt?: number } {
  const limits = obj(raw, "rate_limits");
  const five = limits ? obj(limits, "five_hour") : undefined;
  const seven = limits ? obj(limits, "seven_day") : undefined;
  const r5 = five ? resetMs(num(five, "resets_at")) : undefined;
  const r7 = seven ? resetMs(num(seven, "resets_at")) : undefined;
  return { ...(r5 !== undefined ? { limit5hResetsAt: r5 } : {}), ...(r7 !== undefined ? { limit7dResetsAt: r7 } : {}) };
}

/** The model's id and the effort level, from `raw` for the same reason. */
export function modelInUse(raw: Payload): { modelId?: string; effort?: string } {
  const modelId = str(obj(raw, "model") ?? {}, "id", 200);
  const effort = str(obj(raw, "effort") ?? {}, "level", 40);
  return { ...(modelId !== undefined ? { modelId } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/**
 * The usage windows of an agent other than Claude: what reports them puts them into `raw` under the same name, for the
 * same reason. Claude Code's own statusline has no such key.
 */
export function agentLimits(raw: Payload): { agentLimits?: AgentLimit[] } {
  return Array.isArray(raw.agentLimits) ? { agentLimits: raw.agentLimits as AgentLimit[] } : {};
}

/**
 * A sample as clients get it, in events and in the state. Of `raw` (over a kilobyte, once per thread) they read only
 * the size of the context window; the schema requires the field, so it stays, with just that. The store keeps it all.
 */
export function statuslineForClients(s: Statusline): Statusline {
  const size = num(obj(s.raw, "context_window") ?? {}, "context_window_size");
  return { ...s, raw: size === undefined ? {} : { context_window: { context_window_size: size } } };
}

export function parseStatusline(threadId: string, raw: Payload, now: number, prev?: Statusline): Statusline {
  const model = obj(raw, "model");
  const modelName = model ? (str(model, "display_name", 200) ?? str(model, "id", 200)) : str(raw, "model", 200);
  const cost = obj(raw, "cost");
  const ctx = obj(raw, "context_window");
  const usage = ctx ? obj(ctx, "current_usage") : undefined;
  let contextTokens: number | undefined;
  if (usage) {
    const parts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].map((k) => num(usage, k));
    if (parts.some((v) => v !== undefined)) contextTokens = parts.reduce<number>((a, v) => a + (v ?? 0), 0);
  }
  if (contextTokens === undefined && ctx) contextTokens = num(ctx, "total_input_tokens");
  const limits = obj(raw, "rate_limits");
  const five = limits ? obj(limits, "five_hour") : undefined;
  const seven = limits ? obj(limits, "seven_day") : undefined;
  const limit5h = pct(five ? num(five, "used_percentage") : undefined) ?? prev?.limit5hPct;
  const limit7d = pct(seven ? num(seven, "used_percentage") : undefined) ?? prev?.limit7dPct;
  const costUsd = nonNeg(cost ? num(cost, "total_cost_usd") : undefined);
  const contextPct = pct(ctx ? num(ctx, "used_percentage") : undefined);
  const tokens = nonNeg(contextTokens);
  return {
    threadId,
    ...(modelName !== undefined ? { model: modelName } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(contextPct !== undefined ? { contextPct } : {}),
    ...(tokens !== undefined ? { contextTokens: Math.round(tokens) } : {}),
    ...(limit5h !== undefined ? { limit5hPct: limit5h } : {}),
    ...(limit7d !== undefined ? { limit7dPct: limit7d } : {}),
    ...limitResets(raw),
    ...modelInUse(raw),
    raw,
    updatedAt: now,
  };
}
