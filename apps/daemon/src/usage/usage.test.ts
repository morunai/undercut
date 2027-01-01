import { describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { Ledger } from "./ledger";
import { claudeLimits, claudeWindows, codexLimits, codexWindows } from "./limits";
import { costOf, isLong, priceOf } from "./prices";
import { type ScanPaths, scan } from "./scan";
import { agentHomes, UsageService } from "./service";
import { rangeStart, summarize } from "./summary";

const NOW = new Date(2027, 0, 10, 15, 30).getTime();
const at = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3600_000;

/** A line of Claude Code's history. */
function claude(id: string, usage: object, more: { session?: string; ago?: number; model?: string } = {}): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: at(more.ago ?? HOUR),
    requestId: `req_${id}`,
    sessionId: more.session ?? "s1",
    message: { id, model: more.model ?? "claude-opus-5-6", content: [{ type: "text", text: "x" }], usage },
  })}\n`;
}
const codex = (type: string, payload: object, ago = HOUR) =>
  `${JSON.stringify({ timestamp: at(ago), type, payload })}\n`;
const tokens = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  total_tokens: input + output,
});
const counted = (last: object, total: object, ago?: number) =>
  codex("event_msg", { type: "token_count", info: { last_token_usage: last, total_token_usage: total } }, ago);

function histories() {
  const dir = tempDir("usage-");
  const paths: ScanPaths = {
    ledger: join(dir, "usage.db"),
    claude: [join(dir, "claude")],
    codex: [join(dir, "codex")],
  };
  const write = (path: string, text: string | Uint8Array) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
    return join(dir, path);
  };
  const rows = () => {
    scan(paths, NOW);
    const ledger = new Ledger(paths.ledger);
    try {
      return ledger.used(rangeStart("90d", NOW), "day");
    } finally {
      ledger.close();
    }
  };
  const output = () => rows().reduce((sum, r) => sum + r.output, 0);
  return { dir, paths, write, rows, output };
}

describe("reading the histories", () => {
  test("a reply written in several lines is one request, with its last figures; what is no request does not count", () => {
    const h = histories();
    const u = (output_tokens: number) => ({
      input_tokens: 2,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_1h_input_tokens: 10 },
      output_tokens,
    });
    h.write(
      "claude/p/s1.jsonl",
      claude("m1", u(1)) +
        claude("m1", u(50)) +
        claude("m2", u(7), { model: "<synthetic>" }) +
        `${JSON.stringify({ type: "user", timestamp: at(0), toolUseResult: { usage: { output_tokens: 9 } } })}\n` +
        `${JSON.stringify({ type: "user", message: { content: 'quoted: {"usage":{"output_tokens":9}}' } })}\n`,
    );
    expect(h.rows()).toEqual([
      expect.objectContaining({
        ...{ agent: "claude", model: "claude-opus-5-6", session: "s1", fast: false, long: false },
        ...{ input: 2, cacheRead: 100, cacheWrite: 20, cacheWrite1h: 10, output: 50 },
      }),
    ]);
  });

  test("only what is new is read; a line still being written counts once it is whole", () => {
    const h = histories();
    const file = h.write("claude/p/s1.jsonl", claude("m1", { output_tokens: 1 }));
    expect(h.output()).toBe(1);
    const next = claude("m2", { output_tokens: 10 });
    appendFileSync(file, next.slice(0, 40));
    expect(h.output()).toBe(1);
    appendFileSync(file, next.slice(40));
    expect(h.output()).toBe(11);
    // Another file in its place, shorter: read from the start, and what the old one used stays counted.
    rmSync(file);
    h.write("claude/p/s1.jsonl", claude("m3", { output_tokens: 100 }));
    expect(h.output()).toBe(111);
    rmSync(file);
    expect(h.output()).toBe(111);
  });

  test("a fork's copy of the conversation before it is not used twice, and stays with the session that used it", async () => {
    const h = histories();
    h.write("claude/p/s1.jsonl", claude("m1", { output_tokens: 5 }));
    await Bun.sleep(5); // created later
    h.write(
      "claude/p/a-fork.jsonl",
      claude("m1", { output_tokens: 5 }, { session: "fork" }) + claude("m9", { output_tokens: 3 }, { session: "fork" }),
    );
    expect(h.rows().map((r) => [r.session, r.output])).toEqual([
      ["s1", 5],
      ["fork", 3],
    ]);
  });

  test("Codex: model and session come from lines before; a repeated total is no request; packed files and forks", () => {
    const h = histories();
    const start = codex("session_meta", { id: "c1" }) + codex("turn_context", { model: "gpt-6.3-astra" });
    const first = counted(tokens(100, 60, 5), tokens(100, 60, 5));
    const file = h.write("codex/sessions/2027/a.jsonl", start + first + first);
    expect(h.rows()).toEqual([
      expect.objectContaining({
        agent: "codex",
        model: "gpt-6.3-astra",
        session: "c1",
        input: 40,
        cacheRead: 60,
        output: 5,
      }),
    ]);
    // Goes on in the next scan with what the first one knew.
    appendFileSync(file, first + counted(tokens(10, 0, 1), tokens(110, 60, 6)));
    expect(h.output()).toBe(6);
    const fork =
      codex("session_meta", { id: "c2", forked_from_id: "c1" }, 2000) +
      codex("turn_context", { model: "gpt-6.3-astra" }, 1990) +
      counted(tokens(100, 60, 5), tokens(100, 60, 5), 1980) +
      counted(tokens(20, 0, 30), tokens(120, 60, 35), 100);
    h.write("codex/archived_sessions/b.jsonl.zst", Bun.zstdCompressSync(Buffer.from(fork)));
    expect(h.output()).toBe(36);
    // Newer versions name each request: the totals beside them only repeat it.
    const named =
      codex("session_meta", { id: "c3" }) +
      codex("turn_context", { model: "gpt-6.3-astra" }) +
      codex("token_usage_record", { response_id: "r1", usage: tokens(7, 0, 200) }) +
      counted(tokens(7, 0, 200), tokens(7, 0, 200));
    h.write("codex/sessions/2027/c.jsonl", named);
    expect(h.output()).toBe(236);
  });

  test("a ledger of another version is read again; a broken line or file stops nothing", () => {
    const h = histories();
    h.write("claude/p/s1.jsonl", `{"usage":{ broken\n${claude("m1", { output_tokens: 1 })}`);
    h.write("codex/sessions/x.jsonl.zst", "not packed");
    const complain = console.error;
    console.error = () => {};
    try {
      expect(h.output()).toBe(1);
      const ledger = new Ledger(h.paths.ledger);
      (ledger as unknown as { db: { exec(sql: string): void } }).db.exec("PRAGMA user_version = 99");
      ledger.close();
      expect(h.output()).toBe(1);
    } finally {
      console.error = complain;
    }
  });
});

describe("prices", () => {
  test("dated and bracketed names cost what the plain one does; an unknown model has no price", () => {
    expect(priceOf("claude-opus-4-5-20251101")).toBe(priceOf("claude-opus-4-5"));
    expect(priceOf("claude-opus-5-6[1m]")).toBe(priceOf("claude-opus-5-6"));
    expect(priceOf("claude-opus-5-6")).toBeDefined();
    expect(priceOf("something-new")).toBeUndefined();
  });

  test("each kind at its price, fast mode and long requests more", () => {
    const used = {
      input: 1e6,
      cacheRead: 1e6,
      cacheWrite: 1e6,
      cacheWrite1h: 1e6,
      output: 1e6,
      fast: false,
      long: false,
    };
    const plain = costOf("claude-opus-5-5", used);
    expect(Object.values(plain?.costs ?? {}).map((c) => c.toFixed(2))).toEqual(["4.00", "0.20", "13.00", "20.00"]);
    expect(plain?.saved).toBeCloseTo(3.8);
    expect(costOf("claude-opus-5-5", { ...used, fast: true })?.costs.output).toBe(40);
    expect(isLong("gpt-6.3-astra", 272_000)).toBe(false);
    expect(isLong("gpt-6.3-astra", 272_001)).toBe(true);
    const long = costOf("gpt-6.3-astra", { ...used, long: true })?.costs;
    expect([long?.input, long?.output]).toEqual([16, 60]);
  });
});

describe("the summary", () => {
  test("whole days of the Mac's time zone, or the last 24 hours", () => {
    expect(new Date(rangeStart("7d", NOW))).toEqual(new Date(2027, 0, 4));
    expect(new Date(rangeStart("24h", NOW))).toEqual(new Date(2027, 0, 9, 16));
    const h = histories();
    h.write(
      "claude/p/s1.jsonl",
      claude("m1", { output_tokens: 1 }, { ago: 0 }) + claude("m2", { output_tokens: 1 }, { ago: 16 * HOUR }),
    );
    expect(h.rows().map((r) => new Date(r.at))).toEqual([new Date(2027, 0, 9), new Date(2027, 0, 10)]);
  });

  test("by agent, model, thread and day; what has no price is named and its tokens count", () => {
    const row = { at: 1, agent: "claude", model: "claude-opus-5-5", session: "s1", fast: false, long: false } as const;
    const used = { input: 0, cacheRead: 1e6, cacheWrite: 0, cacheWrite1h: 0, output: 1e6 };
    const s = summarize(
      [
        { ...row, ...used },
        { ...row, ...used, session: "s2" },
        { ...row, ...used, session: "outside", at: 2 },
        { ...row, ...used, agent: "codex", model: "new-model", session: "c" },
      ],
      "7d",
      NOW,
      (session) => (session.startsWith("s") ? { id: "thr", title: "Cart" } : undefined),
    );
    expect(s.sessions).toBe(4);
    expect(s.total.tokens).toBe(8e6);
    expect(s.total.cost).toBeCloseTo(60.6);
    expect(s.cacheSavings).toBeCloseTo(11.4);
    expect(s.unpriced).toEqual(["new-model"]);
    expect(s.agents.map((a) => [a.agent, a.sessions, a.tokens])).toEqual([
      ["claude", 3, 6e6],
      ["codex", 1, 2e6],
    ]);
    expect(s.models.map((m) => m.model)).toEqual(["claude-opus-5-5", "new-model"]);
    expect(s.threads.map((t) => [t.threadId, t.title, t.sessions, t.tokens])).toEqual([
      ["thr", "Cart", 2, 4e6],
      [undefined, undefined, 2, 4e6],
    ]);
    expect(s.series.map((p) => [p.at, p.agent, p.tokens])).toEqual([
      [1, "claude", 4e6],
      [1, "codex", 2e6],
      [2, "claude", 2e6],
    ]);
  });
});

describe("limits", () => {
  const program = (dir: string, text: string) => {
    const path = join(dir, "program");
    writeFileSync(path, `#!/bin/sh\n${text}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const reply = (id: string, response: object) =>
    `echo '${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: id, response } })}'`;

  test("Claude Code says its session, its week and the models with a limit of their own", async () => {
    const dir = tempDir("limits-");
    const resets = "2027-01-10T19:30:00Z";
    const claude = program(
      dir,
      [
        'echo "$@" > args; head -n 2 > asked; echo not json',
        reply("account", { account: { email: "a@example.com", subscriptionType: "max" } }),
        reply("usage", {
          subscription_type: "max",
          rate_limits: {
            five_hour: { utilization: 13, resets_at: resets },
            seven_day: { utilization: 6, resets_at: null },
            model_scoped: [{ display_name: "Fable", utilization: 1, resets_at: resets }],
          },
        }),
        "sleep 30",
      ].join("\n"),
    );
    const account = await claudeLimits(claude, { PATH: process.env.PATH }, dir, () => NOW);
    expect(account).toMatchObject({ agent: "claude", plan: "max", email: "a@example.com", checkedAt: NOW });
    expect(account.windows).toEqual([
      { id: "five_hour", label: "Session", usedPct: 13, resetsAt: Date.parse(resets), lengthMs: 5 * HOUR },
      { id: "seven_day", label: "Weekly", usedPct: 6, lengthMs: 168 * HOUR },
      { id: "model:Fable", label: "Fable", usedPct: 1, resetsAt: Date.parse(resets), lengthMs: 168 * HOUR },
    ]);
    expect(readFileSync(join(dir, "asked"), "utf8")).toContain('"skip_behaviors":true');
    expect(readFileSync(join(dir, "args"), "utf8")).toContain("disableAllHooks");
    expect(claudeWindows({ five_hour: null })).toEqual([]);
  });

  test("Codex says its windows; with an API key there are none, and that is said", async () => {
    const dir = tempDir("limits-");
    const answer = (limits: string) =>
      program(
        dir,
        `echo '{"id":1,"result":{}}'; echo '{"id":2,"result":{"account":{"email":"b@example.com","planType":"plus"}}}'; echo '${limits}'; sleep 30`,
      );
    const env = { PATH: process.env.PATH };
    const primary = { usedPercent: 54, windowDurationMins: 300, resetsAt: NOW / 1000 };
    const some = answer(JSON.stringify({ id: 3, result: { rateLimits: { primary, secondary: null } } }));
    expect(await codexLimits(some, env, dir, () => NOW)).toMatchObject({
      plan: "plus",
      windows: [{ id: "primary", label: "Session", usedPct: 54, resetsAt: NOW, lengthMs: 5 * HOUR }],
    });
    const nothing = await codexLimits(answer('{"id":3,"error":{"message":"no"}}'), env, dir, () => NOW);
    expect(nothing.windows).toEqual([]);
    expect(nothing.problem).toContain("no limits");
    expect(codexWindows({ primary: { usedPercent: 1, windowDurationMins: 43_200 } })[0]?.label).toBe("Monthly");
  });
});

describe("the service", () => {
  test("other homes beside the usual ones count when they were used", () => {
    const home = tempDir("homes-");
    for (const d of [".claude/projects", ".codex-work/sessions", ".codex-empty", ".claude-old/projects"]) {
      mkdirSync(join(home, d), { recursive: true });
    }
    const usual = { claude: join(home, ".claude"), codex: join(home, ".codex") };
    expect(agentHomes(home, usual).map((h) => [h.agent, h.name])).toEqual([
      ["claude", undefined],
      ["claude", "old"],
      ["codex", undefined],
      ["codex", "work"],
    ]);
  });

  test("answers at once while the histories are read, looks again after a minute, and tells only the Mac whose account it is", async () => {
    const h = histories();
    h.write("claude/p/s1.jsonl", claude("m1", { output_tokens: 5 }));
    let now = NOW;
    const scans: (() => void)[] = [];
    let asked = 0;
    const dir = tempDir("program-");
    const program = join(dir, "p");
    writeFileSync(
      program,
      `#!/bin/sh\nread a; read b\n${["account", "usage"].map((id) => `echo '${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: id, response: { account: { email: "a@example.com" }, rate_limits: { five_hour: { utilization: 1 } } } } })}'`).join("\n")}\n`,
    );
    chmodSync(program, 0o755);
    const service = new UsageService({
      home: h.dir,
      homes: () => [{ agent: "claude", dir: "/unused" }],
      program: () => {
        asked++;
        return program;
      },
      env: () => ({ PATH: process.env.PATH }),
      scan: () =>
        new Promise((resolve) =>
          scans.push(() => {
            scan(h.paths, now);
            resolve();
          }),
        ),
      store: {
        listSessions: () => [{ id: "s1", threadId: "thr" }] as never,
        getThread: (id) => (id === "thr" ? ({ id, title: "Cart" } as never) : undefined),
      },
      clock: { now: () => now },
    });
    expect(service.summary("7d")).toMatchObject({ scanning: true, sessions: 0 });
    expect(service.summary("7d").scanning).toBe(true);
    expect(scans).toHaveLength(1);
    scans[0]?.();
    await Bun.sleep(1);
    expect(service.summary("7d")).toMatchObject({
      scanning: false,
      scannedAt: NOW,
      threads: [{ threadId: "thr", title: "Cart" }],
    });
    expect(service.summary("7d", false, "codex").sessions).toBe(0);
    expect(service.summary("7d", true).scanning).toBe(true);
    scans[1]?.();
    await Bun.sleep(1);
    now += 61_000;
    expect(service.summary("24h").scanning).toBe(true);

    expect((await service.accounts(false, true)).accounts[0]?.email).toBe("a@example.com");
    expect((await service.accounts(false, false)).accounts[0]).not.toHaveProperty("email");
    expect(asked).toBe(1);
    await service.accounts(true, true);
    expect(asked).toBe(2);
  });
});
