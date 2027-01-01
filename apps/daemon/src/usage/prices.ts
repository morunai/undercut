/**
 * List prices of the models Claude Code and Codex use, in US dollars per million tokens. From LiteLLM's public price
 * list (model_prices_and_context_window.json, MIT, THIRD_PARTY_NOTICES.md), 2027-01-01. A new model is added here with
 * a release; until then its tokens count and its cost is said to be unknown.
 */
import type { UsageKinds } from "@ccx/protocol";

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** Kept for 5 minutes. */
  cacheWrite: number;
  /** Kept for an hour. */
  cacheWrite1h: number;
  /** Times this in fast mode. */
  fast?: number;
  /** A request with more input than this many tokens costs this much more, for input and for output. */
  long?: [over: number, input: number, output: number];
}

const p = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  cacheWrite1h: number,
  more: Pick<Price, "fast" | "long"> = {},
): Price => ({ input, output, cacheRead, cacheWrite, cacheWrite1h, ...more });

const PRICES: Readonly<Record<string, Price>> = {
  "claude-fable-5": p(10, 50, 1, 12.5, 20),
  "claude-fable-5-1": p(10, 50, 0.25, 12.5, 20),
  "claude-fable-5-2": p(8, 40, 0.2, 10, 16, { fast: 2 }),
  "claude-haiku-4-5": p(1, 5, 0.1, 1.25, 2),
  "claude-haiku-5-5": p(0.1, 0.5, 0.01, 0.125, 0.2, { long: [100_000, 5, 5] }),
  "claude-mythos-5": p(10, 50, 1, 12.5, 20),
  "claude-mythos-5-1": p(10, 50, 0.25, 12.5, 20),
  "claude-mythos-5-2": p(8, 40, 0.2, 10, 16, { fast: 2 }),
  "claude-opus-4-5": p(5, 25, 0.5, 6.25, 10),
  "claude-opus-4-6": p(5, 25, 0.5, 6.25, 10),
  "claude-opus-4-7": p(5, 25, 0.5, 6.25, 10),
  "claude-opus-4-8": p(5, 25, 0.5, 6.25, 10),
  "claude-opus-5": p(5, 25, 0.5, 6.25, 10, { fast: 2 }),
  "claude-opus-5-5": p(4, 20, 0.2, 5, 8, { fast: 2 }),
  "claude-opus-5-6": p(4, 20, 0.2, 5, 8),
  "claude-sonnet-4-5": p(3, 15, 0.3, 3.75, 6),
  "claude-sonnet-4-6": p(3, 15, 0.3, 3.75, 6),
  "claude-sonnet-5": p(2, 10, 0.2, 2.5, 4),
  "claude-sonnet-5-5": p(2, 10, 0.1, 2.5, 4),
  "claude-sonnet-5-6": p(2, 10, 0.1, 2.5, 4),
  "gpt-5": p(1.25, 10, 0.125, 1.25, 1.25),
  "gpt-5-codex": p(1.25, 10, 0.125, 1.25, 1.25),
  "gpt-5-mini": p(0.25, 2, 0.025, 0.25, 0.25),
  "gpt-5-nano": p(0.05, 0.4, 0.005, 0.05, 0.05),
  "gpt-5-pro": p(15, 120, 15, 15, 15),
  "gpt-5.1": p(1.25, 10, 0.125, 1.25, 1.25),
  "gpt-5.1-codex": p(1.25, 10, 0.125, 1.25, 1.25),
  "gpt-5.1-codex-max": p(1.25, 10, 0.125, 1.25, 1.25),
  "gpt-5.1-codex-mini": p(0.25, 2, 0.025, 0.25, 0.25),
  "gpt-5.2": p(1.75, 14, 0.175, 1.75, 1.75),
  "gpt-5.2-codex": p(1.75, 14, 0.175, 1.75, 1.75),
  "gpt-5.2-pro": p(21, 168, 21, 21, 21),
  "gpt-5.3-codex": p(1.75, 14, 0.175, 1.75, 1.75),
  "gpt-5.4": p(2.5, 15, 0.25, 2.5, 2.5, { long: [272_000, 2, 1.5] }),
  "gpt-5.4-mini": p(0.75, 4.5, 0.075, 0.75, 0.75),
  "gpt-5.4-nano": p(0.2, 1.25, 0.02, 0.2, 0.2),
  "gpt-5.4-pro": p(30, 180, 30, 30, 30, { long: [272_000, 2, 1.5] }),
  "gpt-5.5": p(5, 30, 0.5, 5, 5, { long: [272_000, 2, 1.5] }),
  "gpt-5.5-pro": p(30, 180, 30, 30, 30, { long: [272_000, 2, 1.5] }),
  "gpt-5.6": p(5, 30, 0.5, 6.25, 6.25, { long: [272_000, 2, 1.5] }),
  "gpt-5.6-luna": p(0.2, 1.2, 0.02, 0.25, 0.25, { long: [272_000, 2, 1.5] }),
  "gpt-5.6-sol": p(5, 30, 0.5, 6.25, 6.25, { long: [272_000, 2, 1.5] }),
  "gpt-5.6-terra": p(2, 12, 0.2, 2.5, 2.5, { long: [272_000, 2, 1.5] }),
  "gpt-6-astra": p(10, 50, 1, 12.5, 12.5, { long: [272_000, 2, 1.5] }),
  "gpt-6-luna": p(0.1, 0.5, 0.01, 0.125, 0.125, { long: [272_000, 2, 1.5] }),
  "gpt-6-sol": p(2, 10, 0.2, 2.5, 2.5, { long: [272_000, 2, 1.5] }),
  "gpt-6.1-sol": p(2, 10, 0.1, 2.5, 2.5, { long: [272_000, 2, 1.5] }),
  "gpt-6.1-terra": p(1, 5, 0.05, 1.25, 1.25, { long: [272_000, 2, 1.5] }),
  "gpt-6.2-astra": p(8, 40, 0.4, 10, 10, { long: [272_000, 2, 1.5] }),
  "gpt-6.2-sol": p(2, 10, 0.1, 2.5, 2.5, { long: [272_000, 2, 1.5] }),
  "gpt-6.3-astra": p(8, 40, 0.4, 10, 10, { long: [272_000, 2, 1.5] }),
};

/** Of one request, or of many of the same model and kind. */
export interface Used {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
  fast: boolean;
  long: boolean;
}

/** `claude-opus-4-5-20251101`, `gpt-5-2025-08-07` and `claude-opus-5-6[1m]` cost what the plain name does. */
export function priceOf(model: string): Price | undefined {
  return PRICES[model] ?? PRICES[model.replace(/\[.*\]$/, "").replace(/-(?:\d{8}|\d{4}-\d\d-\d\d)$/, "")];
}

/** Whether a request with this much input in all is billed as a long one. */
export function isLong(model: string, input: number): boolean {
  const over = priceOf(model)?.long?.[0];
  return over !== undefined && input > over;
}

/** In dollars by kind, and what reading from the cache saved; undefined for a model without a price. */
export function costOf(model: string, used: Used): { costs: UsageKinds; saved: number } | undefined {
  const price = priceOf(model);
  if (!price) return undefined;
  const fast = used.fast ? (price.fast ?? 1) : 1;
  const input = ((used.long ? (price.long?.[1] ?? 1) : 1) * fast) / 1e6;
  const output = ((used.long ? (price.long?.[2] ?? 1) : 1) * fast) / 1e6;
  return {
    costs: {
      input: used.input * price.input * input,
      cacheRead: used.cacheRead * price.cacheRead * input,
      cacheWrite: (used.cacheWrite * price.cacheWrite + used.cacheWrite1h * price.cacheWrite1h) * input,
      output: used.output * price.output * output,
    },
    saved: used.cacheRead * (price.input - price.cacheRead) * input,
  };
}
