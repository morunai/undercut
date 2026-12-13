import type {
  Agent,
  DaemonState,
  NormalizedMessage,
  Project,
  Statusline,
  Thread,
} from "@/protocol/types";

/** Fake but plausible data for the mock daemon. No real transcripts (SPEC §10). */

const iso = (now: number, minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

export const SEED_IDS = {
  undercut: "p_undercut",
  storefront: "p_storefront",
  featAuth: "t_feat_auth",
  tryRedis: "t_try_redis",
  redisCluster: "t_redis_cluster",
  fixCart: "t_fix_cart",
  checkoutA11y: "t_checkout_a11y",
} as const;

function project(now: number, id: string, name: string, minutesAgo: number): Project {
  return { id, name, repoPath: `~/code/${name}`, createdAt: iso(now, minutesAgo), pinned: false };
}

function thread(
  now: number,
  p: Partial<Thread> & Pick<Thread, "id" | "projectId" | "title" | "status">,
  minutesAgo: number,
): Thread {
  const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const session = `s_${p.id.slice(2)}_1`;
  return {
    kind: "issue",
    worktreePath: `~/code/.ccx/worktrees/${slug}`,
    branch: `ccx/${slug}`,
    tmuxWindow: `ccx:${p.id}`,
    sessionIds: [session],
    activeSessionId: session,
    createdAt: iso(now, minutesAgo),
    updatedAt: iso(now, Math.max(0, minutesAgo - 5)),
    ...p,
  };
}

function agent(
  now: number,
  a: Pick<Agent, "id" | "threadId" | "kind" | "label" | "status">,
  startedMinutesAgo: number,
  endedMinutesAgo?: number,
): Agent {
  return {
    sessionId: `s_${a.threadId.slice(2)}_1`,
    startedAt: iso(now, startedMinutesAgo),
    ...(endedMinutesAgo !== undefined ? { endedAt: iso(now, endedMinutesAgo) } : {}),
    ...(a.kind === "subagent" ? { transcriptPath: `~/.claude/projects/mock/${a.id}.jsonl` } : {}),
    ...a,
  };
}

export function statusline(
  threadId: string,
  model: string,
  contextPct: number,
  costUsd: number,
  limit5hPct: number,
  limit7dPct: number,
): Statusline {
  return {
    threadId,
    model,
    contextPct,
    contextTokens: Math.round((contextPct / 100) * 200_000),
    costUsd,
    limit5hPct,
    limit7dPct,
    raw: null,
  };
}

export function seedState(now: number): DaemonState {
  const I = SEED_IDS;
  const projects = [
    project(now, I.undercut, "undercut", 60 * 24 * 3),
    project(now, I.storefront, "storefront", 60 * 24 * 9),
  ];
  const threads: Thread[] = [
    thread(
      now,
      {
        id: I.featAuth,
        projectId: I.undercut,
        title: "feat-auth",
        status: "working",
        statusNote: "wiring token refresh",
      },
      180,
    ),
    thread(
      now,
      {
        id: I.tryRedis,
        projectId: I.undercut,
        title: "try Redis",
        kind: "fork",
        status: "needs_input",
        parentThreadId: I.featAuth,
        forkPointMessageUuid: "m_feat_auth_0014",
        forkPointMessageIndex: 14,
      },
      95,
    ),
    thread(
      now,
      {
        id: I.redisCluster,
        projectId: I.undercut,
        title: "redis cluster mode",
        kind: "fork",
        status: "idle",
        parentThreadId: I.tryRedis,
        forkPointMessageUuid: "m_try_redis_0006",
        forkPointMessageIndex: 6,
      },
      40,
    ),
    thread(now, { id: I.fixCart, projectId: I.storefront, title: "fix-cart", status: "done" }, 600),
    thread(
      now,
      {
        id: I.checkoutA11y,
        projectId: I.storefront,
        title: "checkout a11y",
        kind: "task",
        status: "needs_input",
      },
      300,
    ),
  ];
  const agents: Agent[] = [
    agent(now, { id: "toolu_e2e", threadId: I.featAuth, kind: "subagent", label: "e2e", status: "running" }, 2),
    agent(now, { id: "toolu_reruns", threadId: I.featAuth, kind: "subagent", label: "reruns", status: "running" }, 0.6),
    agent(now, { id: "toolu_dev", threadId: I.featAuth, kind: "shell", label: "bun run dev", status: "running" }, 14),
    agent(now, { id: "toolu_lint", threadId: I.featAuth, kind: "subagent", label: "lint", status: "done" }, 30, 27),
    agent(now, { id: "toolu_schema", threadId: I.featAuth, kind: "subagent", label: "schema audit", status: "done" }, 50, 41),
    agent(now, { id: "toolu_flaky", threadId: I.featAuth, kind: "subagent", label: "flaky repro", status: "failed" }, 70, 66),
    agent(now, { id: "toolu_bench", threadId: I.tryRedis, kind: "subagent", label: "bench", status: "done" }, 20, 12),
    agent(now, { id: "toolu_storybook", threadId: I.checkoutA11y, kind: "shell", label: "bun run storybook", status: "interrupted" }, 90, 75),
    agent(now, { id: "toolu_axe", threadId: I.checkoutA11y, kind: "subagent", label: "axe scan", status: "interrupted" }, 80, 75),
  ];
  const statuslines = [
    statusline(I.featAuth, "Opus", 42, 3.18, 37, 12),
    statusline(I.tryRedis, "Opus", 61, 1.04, 37, 12),
    statusline(I.redisCluster, "Sonnet", 18, 0.22, 37, 12),
    statusline(I.fixCart, "Sonnet", 74, 2.41, 9, 21),
    statusline(I.checkoutA11y, "Opus", 88, 4.9, 9, 21),
  ];
  const permissions = [
    {
      id: "perm_1",
      threadId: I.tryRedis,
      toolName: "Bash",
      summary: "docker compose up -d redis",
      createdAt: iso(now, 1),
    },
  ];
  return { projects, threads, agents, statuslines, permissions };
}

/** Scripted transcript bodies; the mock streams them out over time for running agents. */
export function seedTranscript(agentId: string, label: string, startedAt: string): NormalizedMessage[] {
  const t0 = Date.parse(startedAt);
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const u = (n: number) => `${agentId}_m${n}`;
  const tool = `${agentId}_tool`;
  const scripts: Record<string, NormalizedMessage[]> = {
    e2e: [
      { uuid: u(1), ts: at(0), type: "user", text: "Run the auth e2e suite against the dev server and report any failures with the failing assertion." },
      { uuid: u(2), ts: at(3), type: "thinking", text: "The dev server is already running on :3000 (background shell). I should run only the auth specs first, then widen if they pass." },
      { uuid: u(3), ts: at(5), type: "tool_use", toolUseId: `${tool}_1`, name: "Bash", input: { command: "bun test e2e/auth --reporter=dot", timeout: 120000 } },
      { uuid: u(4), ts: at(41), type: "tool_result", toolUseId: `${tool}_1`, isError: true, content: "e2e/auth/refresh.spec.ts:\n  ✗ refreshes an expired access token\n    expected 200, received 401\n\n14 pass, 1 fail" },
      { uuid: u(5), ts: at(44), type: "tool_use", toolUseId: `${tool}_2`, name: "Read", input: { file_path: "src/auth/refresh.ts", offset: 20, limit: 40 } },
      { uuid: u(6), ts: at(45), type: "tool_result", toolUseId: `${tool}_2`, isError: false, content: "22  export async function refresh(token: string) {\n23    const res = await fetch(`${API}/token`, {\n24      method: \"POST\",\n25      body: JSON.stringify({ token }),\n26    });" },
      { uuid: u(7), ts: at(52), type: "assistant", text: "1 failure: `refresh.spec.ts › refreshes an expired access token` gets 401. `refresh()` posts the token in the body but the endpoint expects it in the `Authorization` header." },
    ],
    reruns: [
      { uuid: u(1), ts: at(0), type: "user", text: "Re-run the 3 flaky unit tests 20x each and tell me which ones are actually flaky." },
      { uuid: u(2), ts: at(2), type: "tool_use", toolUseId: `${tool}_1`, name: "Bash", input: { command: "for i in $(seq 20); do bun test src/session --bail; done" } },
      { uuid: u(3), ts: at(30), type: "tool_result", toolUseId: `${tool}_1`, isError: false, content: "20/20 runs passed" },
      { uuid: u(4), ts: at(31), type: "thinking", text: "session tests are stable; next the clock-dependent ones." },
      { uuid: u(5), ts: at(33), type: "assistant", text: "`src/session` is stable over 20 runs. Moving on to `src/clock`." },
    ],
  };
  return (
    scripts[label] ?? [
      { uuid: u(1), ts: at(0), type: "user", text: `Task: ${label}` },
      { uuid: u(2), ts: at(2), type: "thinking", text: "Plan: scan the relevant files, then summarize." },
      { uuid: u(3), ts: at(4), type: "tool_use", toolUseId: `${tool}_1`, name: "Grep", input: { pattern: "TODO", path: "src" } },
      { uuid: u(4), ts: at(6), type: "tool_result", toolUseId: `${tool}_1`, isError: false, content: "src/auth/session.ts:41: // TODO: rotate keys\nsrc/api/client.ts:12: // TODO: retry on 503" },
      { uuid: u(5), ts: at(9), type: "assistant", text: `Done with ${label}: found 2 TODOs worth tracking.` },
    ]
  );
}

/** Labels the simulation picks from when spawning new subagents. */
export const SPAWN_LABELS = ["explore", "typecheck", "docs", "migrations", "perf"];
