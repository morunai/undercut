/**
 * What one line of an agent's history says was used. The rules follow T3 Code's readers (claudeUsage.ts, codexUsage.ts;
 * MIT, THIRD_PARTY_NOTICES.md), without the cases only its own sessions have.
 */
import { isLong, type Used } from "./prices";

/** One request to a model. The same `key` again is the same request, written again: the larger figures count. */
export interface UsageRecord extends Used {
  key: string;
  at: number;
  model: string;
  session: string;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const parse = (line: string): Json | undefined => {
  try {
    return obj(JSON.parse(line));
  } catch {
    return undefined;
  }
};

/** In a line of Claude Code's history that counts. Quoted inside a tool's output it is escaped and does not match. */
export const CLAUDE_MARK = '"usage":{';

export function claudeRecords(line: string): UsageRecord[] {
  const r = parse(line);
  const message = obj(r?.message);
  const usage = obj(message?.usage);
  const at = Date.parse(text(r?.timestamp));
  if (r?.type !== "assistant" || !message || !usage || Number.isNaN(at)) return [];
  const id = text(message.id);
  const key = id || r.requestId ? `${id}:${text(r.requestId)}` : text(r.uuid);
  const one = (model: string, u: Json, key: string): UsageRecord[] => {
    // `<synthetic>`: Claude Code's own words, never sent to a model.
    if (!model || model.startsWith("<") || !key) return [];
    const write = count(u.cache_creation_input_tokens);
    const hour = Math.min(write, count(obj(u.cache_creation)?.ephemeral_1h_input_tokens));
    const input = count(u.input_tokens);
    const cacheRead = count(u.cache_read_input_tokens);
    return [
      {
        key,
        at,
        model,
        session: text(r.sessionId),
        input,
        cacheRead,
        cacheWrite: write - hour,
        cacheWrite1h: hour,
        output: count(u.output_tokens),
        fast: usage.speed === "fast",
        long: isLong(model, input + cacheRead + write),
      },
    ];
  };
  // An advisor is another model at its own price, and is only in `iterations`.
  const iterations = Array.isArray(usage.iterations) ? usage.iterations.map(obj) : [];
  return [
    ...one(text(message.model), usage, key),
    ...iterations.flatMap((i, n) => (i?.type === "advisor_message" ? one(text(i.model), i, `${key}:${n}`) : [])),
  ];
}

/** In the lines of a Codex rollout that matter. */
export const CODEX_MARKS = [
  '"session_meta"',
  '"turn_context"',
  '"thread_settings_applied"',
  '"token_count"',
  '"token_usage_record"',
];

/** What a rollout has said so far: its usage lines name neither the model nor the session. */
export interface CodexState {
  session: string;
  model: string;
  fast: boolean;
  /** Requests are named one by one; the running totals then only repeat them. */
  named?: boolean;
  /** The last running total: written again without a new request in it. */
  total?: string;
  /** A fork starts with a copy of its parent's history, written in one go: the time of its last line. */
  copyAt?: number;
}

export const codexStart = (): CodexState => ({ session: "", model: "", fast: false });
const COPY_GAP_MS = 1000;

export function codexRecords(line: string, state: CodexState): UsageRecord[] {
  const r = parse(line);
  const payload = obj(r?.payload);
  if (!r || !payload) return [];
  const at = Date.parse(text(r.timestamp));
  if (r.type === "session_meta") {
    if (state.session) return []; // of the thread it was forked from
    state.session = text(payload.id) || text(payload.session_id);
    const spawned = obj(obj(obj(payload.source)?.subagent)?.thread_spawn);
    if (payload.forked_from_id || spawned?.parent_thread_id) state.copyAt = at;
    return [];
  }
  if (r.type === "turn_context") {
    state.model = text(payload.model) || state.model;
    state.named = false;
    return [];
  }
  if (payload.type === "thread_settings_applied") {
    const tier = text(obj(payload.thread_settings)?.service_tier);
    state.fast = tier === "fast" || tier === "priority";
    return [];
  }
  const named = r.type === "token_usage_record";
  if ((!named && payload.type !== "token_count") || Number.isNaN(at)) return [];
  const info = obj(payload.info);
  const used = obj(named ? payload.usage : info?.last_token_usage);
  const total = named ? undefined : JSON.stringify(info?.total_token_usage ?? null);
  const again = total !== undefined && total !== "null" && total === state.total;
  if (total !== undefined) state.total = total;
  if (state.copyAt !== undefined) {
    if (at - state.copyAt < COPY_GAP_MS) {
      state.copyAt = at;
      return [];
    }
    state.copyAt = undefined;
  }
  const response = named ? text(payload.response_id) : "";
  if (response) state.named = true;
  if (!used || !state.model || again || (named ? !response : state.named)) return [];
  const all = count(used.input_tokens);
  const output = count(used.output_tokens);
  if (all + output === 0) return [];
  const cacheRead = Math.min(all, count(used.cached_input_tokens));
  const cacheWrite = Math.min(all - cacheRead, count(used.cache_write_input_tokens));
  return [
    {
      key: `codex:${state.session}:${response || `${at}:${total}`}`,
      at,
      model: state.model,
      session: state.session,
      input: all - cacheRead - cacheWrite,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      output,
      fast: state.fast,
      long: isLong(state.model, all),
    },
  ];
}
