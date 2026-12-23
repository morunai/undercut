/** Statusline tolerance (D35, DECISIONS-2026-12-13): every field optional, never NaN, whatever the backend. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseStatusline, statuslineForClients } from "./statusline";

const FIXTURES = join(import.meta.dir, "../../../../fixtures/poc");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as Record<string, unknown>;

/** No NaN / Infinity / null anywhere in what the daemon stores and sends. */
function clean(value: unknown): boolean {
  const json = JSON.stringify(value, (_k, v) => (typeof v === "number" && !Number.isFinite(v) ? "BAD" : v));
  return !json.includes('"BAD"');
}

test("clients get the window size of `raw` and nothing else of it; the figures are untouched", () => {
  const raw = fixture("statusline-stdin.json");
  const s = parseStatusline("thr_a", raw, 5);
  const size = (raw.context_window as Record<string, unknown>).context_window_size as number;
  expect(size).toBeGreaterThan(0);
  expect(statuslineForClients(s)).toEqual({ ...s, raw: { context_window: { context_window_size: size } } });
  expect(s.raw).toBe(raw);
  const bare = parseStatusline("thr_a", { context_window: null, cwd: "/repos/a" }, 5);
  expect(statuslineForClients(bare)).toEqual({ ...bare, raw: {} });
});

describe("parseStatusline", () => {
  test("API-key / Bedrock / GLM shape: no rate_limits, no cost, null usage → only what is known", () => {
    const raw = fixture("statusline-stdin.api-backend.json");
    const s = parseStatusline("thr_a", raw, 5);
    const model = "example-backend-model";
    expect(s).toEqual({ threadId: "thr_a", model, modelId: model, contextTokens: 0, raw, updatedAt: 5 });
    expect(clean(s)).toBe(true);
  });

  test("model id and effort", () => {
    const raw = { model: { id: "claude-opus-5-6", display_name: "Opus 5.6" }, effort: { level: "xhigh" } };
    expect(parseStatusline("thr_a", raw, 1)).toMatchObject({
      model: "Opus 5.6",
      modelId: "claude-opus-5-6",
      effort: "xhigh",
    });
  });

  test("an empty object is a valid sample", () => {
    expect(parseStatusline("thr_a", {}, 1)).toEqual({ threadId: "thr_a", raw: {}, updatedAt: 1 });
  });

  test("wrong types, nulls, non-finite and out-of-range numbers are dropped or clamped, never NaN", () => {
    const raw = {
      model: null,
      cost: { total_cost_usd: "0.5" },
      context_window: {
        used_percentage: Number.POSITIVE_INFINITY,
        total_input_tokens: -3,
        current_usage: { input_tokens: "x" },
      },
      rate_limits: { five_hour: { used_percentage: 250 }, seven_day: null },
    } as unknown as Record<string, unknown>;
    const s = parseStatusline("thr_a", raw, 1);
    expect(s).toEqual({ threadId: "thr_a", limit5hPct: 100, raw, updatedAt: 1 });
    const { raw: _raw, ...parsed } = s; // `raw` is the unmodified stdin (JSON.stringify turns Infinity into null)
    expect(clean(parsed)).toBe(true);
    // `rate_limits: null` and a string model id both work.
    expect(parseStatusline("thr_a", { model: "glm-4.6", rate_limits: null }, 1)).toEqual({
      threadId: "thr_a",
      model: "glm-4.6",
      raw: { model: "glm-4.6", rate_limits: null },
      updatedAt: 1,
    });
  });

  test("last known limits carry over (subscription), and are never invented when none were ever seen", () => {
    const sub = parseStatusline("thr_a", fixture("statusline-stdin.json"), 1);
    expect(sub).toMatchObject({ limit5hPct: 79, limit7dPct: 10, costUsd: 0.0086 });
    const next = parseStatusline("thr_a", fixture("statusline-stdin.api-backend.json"), 2, sub);
    expect(next).toMatchObject({ limit5hPct: 79, limit7dPct: 10 });
    expect(next.costUsd).toBeUndefined();
    const api = parseStatusline("thr_b", fixture("statusline-stdin.api-backend.json"), 2, undefined);
    expect(api.limit5hPct).toBeUndefined();
    expect(api.limit7dPct).toBeUndefined();
  });

  test("reset times (epoch s → ms) come with the windows the sample carries", () => {
    const sub = parseStatusline("thr_a", fixture("statusline-stdin.json"), 1);
    expect(sub).toMatchObject({ limit5hResetsAt: 1700010000000, limit7dResetsAt: 1700300000000 });
    // After a 5h reset the TUI sends only seven_day: the 5h percentage carries over (D35), without a reset time.
    const raw = { rate_limits: { seven_day: { used_percentage: 12, resets_at: 1700400000 } } };
    const next = parseStatusline("thr_a", raw, 2, sub);
    expect(next).toMatchObject({ limit5hPct: 79, limit7dPct: 12, limit7dResetsAt: 1700400000000 });
    expect(next.limit5hResetsAt).toBeUndefined();
    // No resets_at, or a nonsense one: no reset time, the percentage still counts.
    const bare = parseStatusline("thr_b", { rate_limits: { five_hour: { used_percentage: 5, resets_at: -1 } } }, 3);
    expect(bare.limit5hPct).toBe(5);
    expect(bare.limit5hResetsAt).toBeUndefined();
  });
});
