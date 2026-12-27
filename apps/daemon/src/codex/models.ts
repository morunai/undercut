/** The models Codex offers, and what the apps show of a thread's model and usage, in the forms Claude Code has. Pure. */
import type { AgentLimit, ClaudeModel } from "@ccx/protocol";

/** Of `model/list`; effort levels and speed tiers differ from model to model. */
export interface CodexModel {
  model: string;
  displayName?: string;
  description?: string;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string | null;
  serviceTiers?: { id: string; name: string }[];
  defaultServiceTier?: string | null;
}

export interface RateLimits {
  limitId?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
}
interface RateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  /** Seconds. */
  resetsAt?: number | null;
}

export interface InUse {
  model: string;
  effort?: string | null;
  /** null: the model's own. */
  tier?: string | null;
  /** What the last request held, and how much fits. */
  tokens?: number;
  window?: number | null;
  limits: readonly AgentLimit[];
}

export const effortsOf = (m: CodexModel): string[] =>
  (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter((e) => typeof e === "string");

export const modelRow = (m: CodexModel): ClaudeModel => ({
  id: m.model,
  modelId: m.model,
  name: m.displayName || m.model,
  ...(m.description ? { description: m.description } : {}),
  efforts: effortsOf(m),
});

/** A faster tier uses the plan up sooner, so it is part of the model's name. */
export function statuslineOf(now: InUse, models: readonly CodexModel[]): Record<string, unknown> {
  const model = models.find((m) => m.model === now.model);
  const tier = model?.serviceTiers?.find((t) => t.id === (now.tier ?? model.defaultServiceTier));
  const effort = now.effort ?? model?.defaultReasoningEffort;
  const { tokens, window } = now;
  return {
    model: { id: now.model, display_name: [model?.displayName || now.model, tier?.name].filter(Boolean).join(" · ") },
    ...(effort ? { effort: { level: effort } } : {}),
    ...(tokens !== undefined && window
      ? {
          context_window: {
            total_input_tokens: tokens,
            context_window_size: window,
            used_percentage: (tokens / window) * 100,
          },
        }
      : {}),
    agentLimits: now.limits,
  };
}

/**
 * The plan's windows after an update, by their length and never by their place. An update may leave one out that is
 * still there. Limits of their own for one model (`limitId`) are not the plan's.
 */
export function mergeLimits(known: readonly AgentLimit[], update: RateLimits): AgentLimit[] {
  if ((update.limitId ?? "codex") !== "codex") return [...known];
  const byWindow = new Map(known.map((l) => [l.windowMin, l]));
  for (const w of [update.primary, update.secondary]) {
    if (typeof w?.usedPercent !== "number" || !w.windowDurationMins) continue;
    byWindow.set(w.windowDurationMins, {
      usedPct: Math.max(0, Math.min(100, w.usedPercent)),
      windowMin: w.windowDurationMins,
      ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}),
    });
  }
  return [...byWindow.values()].sort((a, b) => a.windowMin - b.windowMin);
}
