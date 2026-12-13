import type { Statusline } from "@ccx/protocol";

/** Statusline fields the header can show. Each is absent unless the daemon sent a usable value. */
export interface StatuslineMeters {
  model?: string;
  contextPct?: number;
  contextTokens?: number;
  limit5hPct?: number;
  limit7dPct?: number;
  costUsd?: number;
  /** At least one field is present. */
  any: boolean;
}

/** A finite number, else undefined (null, NaN, Infinity, strings from a misbehaving relay). */
function finite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Which statusline parts to show. Subscription backends send all of them; API-key, GLM and Bedrock backends send no
 * `rate_limits` (5h / 7d), often no cost, and null context usage before the first reply
 * (fixtures/poc/statusline-stdin.api-backend.json). Missing parts are hidden rather than drawn as 0% or NaN.
 */
export function meters(s: Statusline | undefined): StatuslineMeters {
  if (!s) return { any: false };
  const model = typeof s.model === "string" && s.model.trim() ? s.model.trim() : undefined;
  const out: StatuslineMeters = {
    ...(model ? { model } : {}),
    ...pick("contextPct", finite(s.contextPct)),
    ...pick("contextTokens", finite(s.contextTokens)),
    ...pick("limit5hPct", finite(s.limit5hPct)),
    ...pick("limit7dPct", finite(s.limit7dPct)),
    ...pick("costUsd", finite(s.costUsd)),
    any: false,
  };
  out.any = Object.keys(out).length > 1;
  return out;
}

function pick<K extends string>(key: K, v: number | undefined): Partial<Record<K, number>> {
  return v === undefined ? {} : ({ [key]: v } as Record<K, number>);
}
