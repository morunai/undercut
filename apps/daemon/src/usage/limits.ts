/**
 * The limits of the accounts Claude Code and Codex are signed in to, asked of the programs themselves (as `/usage` and
 * `/status` do): ccx never opens their credentials. Neither starts a conversation or sends anything to a model.
 */
import type { UsageAccount, UsageWindow } from "@ccx/protocol";

const TIMEOUT_MS = 20_000;
const HOUR_MS = 3600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

type Env = Readonly<Record<string, string | undefined>>;
type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const percent = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : undefined;

/** Writes `ask` to `cmd` and hands each line of its answer to `take` until that says it has all. */
async function talk(
  cmd: string[],
  env: Env,
  cwd: string,
  ask: object[],
  take: (answer: Json) => boolean,
): Promise<void> {
  const proc = Bun.spawn(cmd, { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS });
  try {
    proc.stdin.write(ask.map((m) => `${JSON.stringify(m)}\n`).join(""));
    proc.stdin.flush();
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        let answer: Json | undefined;
        try {
          answer = obj(JSON.parse(line));
        } catch {
          continue;
        }
        if (answer && take(answer)) return;
      }
    }
    throw new Error("it ended without an answer");
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

const NO_LIMITS = "This account reports no limits: an API key has none, and a plan only once it was used.";

export async function claudeLimits(claude: string, env: Env, cwd: string, now: () => number): Promise<UsageAccount> {
  const request = (id: string, request: object) => ({ type: "control_request", request_id: id, request });
  let account: Json | undefined;
  let usage: Json | undefined;
  await talk(
    [
      claude,
      ...["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
      // Only the user's own settings say who is signed in; nothing of a project, no hook and no MCP server is started.
      ...["--setting-sources", "user", "--settings", '{"disableAllHooks":true}', "--strict-mcp-config"],
      "--no-session-persistence",
    ],
    env,
    cwd,
    [
      request("account", { subtype: "initialize" }),
      // Without `skip_behaviors` it reads every conversation on the Mac first.
      request("usage", { subtype: "get_usage", skip_behaviors: true }),
    ],
    (answer) => {
      const r = obj(answer.response);
      if (answer.type !== "control_response" || !r) return false;
      if (r.subtype !== "success") throw new Error(text(r.error) ?? "it refused");
      if (r.request_id === "account") account = obj(obj(r.response)?.account) ?? {};
      if (r.request_id === "usage") usage = obj(r.response) ?? {};
      return account !== undefined && usage !== undefined;
    },
  );
  const windows = claudeWindows(obj(usage?.rate_limits) ?? {});
  const plan = text(usage?.subscription_type) ?? text(account?.subscriptionType);
  const email = text(account?.email);
  return {
    agent: "claude",
    checkedAt: now(),
    ...(plan ? { plan } : {}),
    ...(email ? { email } : {}),
    ...(windows.length === 0 ? { problem: NO_LIMITS } : {}),
    windows,
  };
}

export function claudeWindows(limits: Json): UsageWindow[] {
  const one = (id: string, label: string, v: unknown, lengthMs: number): UsageWindow[] => {
    const w = obj(v);
    const usedPct = percent(w?.utilization);
    const resetsAt = Date.parse(text(w?.resets_at) ?? "");
    return usedPct === undefined
      ? []
      : [{ id, label, usedPct, ...(Number.isNaN(resetsAt) ? {} : { resetsAt }), lengthMs }];
  };
  const models = Array.isArray(limits.model_scoped) ? limits.model_scoped.map(obj) : [];
  return [
    ...one("five_hour", "Session", limits.five_hour, 5 * HOUR_MS),
    ...one("seven_day", "Weekly", limits.seven_day, WEEK_MS),
    ...models.flatMap((m) => {
      const name = text(m?.display_name);
      return name ? one(`model:${name}`, name, m, WEEK_MS) : [];
    }),
  ];
}

export async function codexLimits(codex: string, env: Env, cwd: string, now: () => number): Promise<UsageAccount> {
  let account: Json | undefined;
  let limits: Json | undefined;
  await talk(
    [codex, "app-server"],
    env,
    cwd,
    [
      { id: 1, method: "initialize", params: { clientInfo: { name: "ccx", title: "Undercut", version: "0" } } },
      { method: "initialized" },
      { id: 2, method: "account/read", params: { refreshToken: false } },
      { id: 3, method: "account/rateLimits/read" },
    ],
    (answer) => {
      // Somebody with an API key has an account and no limits: refused, and that is the answer.
      if (answer.id === 2) account = obj(obj(answer.result)?.account) ?? {};
      if (answer.id === 3) limits = obj(obj(answer.result)?.rateLimits) ?? {};
      return account !== undefined && limits !== undefined;
    },
  );
  const windows = codexWindows(limits ?? {});
  const plan = text(account?.planType) ?? text(limits?.planType);
  const email = text(account?.email);
  return {
    agent: "codex",
    checkedAt: now(),
    ...(plan ? { plan } : {}),
    ...(email ? { email } : {}),
    ...(windows.length === 0 ? { problem: NO_LIMITS } : {}),
    windows,
  };
}

export function codexWindows(limits: Json): UsageWindow[] {
  return ["primary", "secondary"].flatMap((id) => {
    const w = obj(limits[id]);
    const usedPct = percent(w?.usedPercent);
    if (usedPct === undefined) return [];
    const minutes = typeof w?.windowDurationMins === "number" ? w.windowDurationMins : undefined;
    const resets = typeof w?.resetsAt === "number" ? w.resetsAt * 1000 : undefined;
    const days = (minutes ?? 0) / 60 / 24;
    const label = minutes === undefined ? "Limit" : days < 1 ? "Session" : days < 20 ? "Weekly" : "Monthly";
    return [
      {
        id,
        label,
        usedPct,
        ...(resets ? { resetsAt: resets } : {}),
        ...(minutes ? { lengthMs: minutes * 60_000 } : {}),
      },
    ];
  });
}
