/** GET /v1/usage: the ledger's figures of a range, with prices and the threads they belong to. */
import type { UsageAmount, UsageKinds, UsageSummary } from "@ccx/protocol";
import type { UsedRow } from "./ledger";
import { costOf } from "./prices";

const DAY_MS = 24 * 3600_000;
export const RANGES = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 } as const;
export type UsageRange = keyof typeof RANGES;

/** 24h: the last 24 hours, from a full hour. Else whole days, today and the ones before it. */
export function rangeStart(range: UsageRange, now: number): number {
  if (range === "24h") return Math.floor((now - DAY_MS) / 3600_000) * 3600_000 + 3600_000;
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - RANGES[range] + 1);
  return day.getTime();
}

const none = (): UsageKinds => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const sum = (k: UsageKinds): number => k.input + k.cacheRead + k.cacheWrite + k.output;

export function summarize(
  rows: readonly UsedRow[],
  range: UsageRange,
  now: number,
  /** The thread a session belongs to. */
  threadOf: (session: string) => { id: string; title: string } | undefined,
): Omit<UsageSummary, "scanning" | "progress" | "scannedAt"> {
  const tokens = none();
  const costs = none();
  let cacheSavings = 0;
  const unpriced = new Set<string>();
  const sessions = new Set<string>();
  const group = <T extends object>() => {
    const all = new Map<string, T & UsageAmount & { seen: Set<string> }>();
    return {
      add(key: string, head: T, amount: UsageAmount, session: string) {
        const at = all.get(key) ?? { ...head, cost: 0, tokens: 0, seen: new Set<string>() };
        at.cost += amount.cost;
        at.tokens += amount.tokens;
        at.seen.add(session);
        all.set(key, at);
      },
      /** Most expensive first; what has no price after that, by its tokens. */
      list: () => [...all.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
    };
  };
  const agents = group<{ agent: string }>();
  const models = group<{ agent: string; model: string }>();
  const threads = group<{ threadId?: string; title?: string }>();
  const series = group<{ at: number; agent: string }>();
  for (const r of rows) {
    const used: UsageKinds = {
      input: r.input,
      cacheRead: r.cacheRead,
      cacheWrite: r.cacheWrite + r.cacheWrite1h,
      output: r.output,
    };
    const cost = costOf(r.model, r);
    if (!cost) unpriced.add(r.model);
    for (const kind of Object.keys(tokens) as (keyof UsageKinds)[]) {
      tokens[kind] += used[kind];
      costs[kind] += cost?.costs[kind] ?? 0;
    }
    cacheSavings += cost?.saved ?? 0;
    const amount = { cost: cost ? sum(cost.costs) : 0, tokens: sum(used) };
    const session = `${r.agent}:${r.session}`;
    sessions.add(session);
    agents.add(r.agent, { agent: r.agent }, amount, session);
    models.add(`${r.agent}:${r.model}`, { agent: r.agent, model: r.model }, amount, session);
    const thread = threadOf(r.session);
    threads.add(thread?.id ?? "", thread ? { threadId: thread.id, title: thread.title } : {}, amount, session);
    series.add(`${r.at}:${r.agent}`, { at: r.at, agent: r.agent }, amount, session);
  }
  return {
    range,
    from: rangeStart(range, now),
    to: now,
    bucket: range === "24h" ? "hour" : "day",
    sessions: sessions.size,
    total: { cost: sum(costs), tokens: sum(tokens) },
    tokens,
    costs,
    cacheSavings,
    agents: agents.list().map(({ seen, ...a }) => ({ ...a, sessions: seen.size })),
    models: models.list().map(({ seen: _, ...m }) => m),
    threads: threads.list().map(({ seen, ...t }) => ({ ...t, sessions: seen.size })),
    series: series
      .list()
      .map(({ seen: _, ...p }) => p)
      .sort((a, b) => a.at - b.at),
    unpriced: [...unpriced].sort(),
  };
}
