/**
 * Statusline relay ingest (SPEC §4.4, ADR 0001 D35): every field is optional; the last known
 * `rate_limits` are kept when a sample omits them. `raw` is the unmodified stdin JSON.
 */
import type { Statusline } from "@ccx/protocol";
import { num, obj, type Payload, str } from "./payload";

function pct(v: number | undefined): number | undefined {
  return v === undefined ? undefined : Math.max(0, Math.min(100, v));
}

function nonNeg(v: number | undefined): number | undefined {
  return v === undefined || v < 0 ? undefined : v;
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
    raw,
    updatedAt: now,
  };
}
