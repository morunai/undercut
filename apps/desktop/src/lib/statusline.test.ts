import type { Statusline } from "@ccx/protocol";
import { describe, expect, it } from "vitest";
import { meters } from "./statusline";

const base = { threadId: "thr_1", raw: {}, updatedAt: 0 } satisfies Statusline;

describe("statusline meters", () => {
  it("shows every part a subscription backend sends", () => {
    const m = meters({
      ...base,
      model: "Opus",
      contextPct: 42,
      contextTokens: 84_000,
      limit5hPct: 37,
      limit7dPct: 12,
      costUsd: 3.18,
    });
    expect(m).toEqual({
      model: "Opus",
      contextPct: 42,
      contextTokens: 84_000,
      limit5hPct: 37,
      limit7dPct: 12,
      costUsd: 3.18,
      any: true,
    });
  });

  it("hides limits and cost an API-key / GLM / Bedrock backend never sends", () => {
    expect(meters({ ...base, model: "glm-4.6", contextPct: 23 })).toEqual({
      model: "glm-4.6",
      contextPct: 23,
      any: true,
    });
  });

  it("never yields NaN, null or Infinity, and nothing at all for an empty statusline", () => {
    const junk = {
      ...base,
      model: "  ",
      contextPct: Number.NaN,
      contextTokens: null,
      limit5hPct: Number.POSITIVE_INFINITY,
      limit7dPct: "12",
      costUsd: undefined,
    } as unknown as Statusline;
    expect(meters(junk)).toEqual({ any: false });
    expect(meters(undefined)).toEqual({ any: false });
    // 0 is a real value (fresh session), not "missing".
    expect(meters({ ...base, contextPct: 0, costUsd: 0 })).toEqual({ contextPct: 0, costUsd: 0, any: true });
  });
});
