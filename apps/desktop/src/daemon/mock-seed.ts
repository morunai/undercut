import type {
  Agent,
  Lane,
  PermissionRequest,
  Project,
  Session,
  Statusline,
  Thread,
  TranscriptMessage,
} from "@ccx/protocol";
import type { DaemonState } from "./client";

/** Fake but plausible data for the mock daemon. No real transcripts (SPEC §10). Timestamps are epoch ms. */

const ago = (now: number, minutes: number) => Math.round(now - minutes * 60_000);

export const SEED_IDS = {
  undercut: "prj_undercut",
  storefront: "prj_storefront",
  featAuth: "thr_feat_auth",
  tryRedis: "thr_try_redis",
  redisCluster: "thr_redis_cluster",
  docsPass: "thr_docs_pass",
  fixCart: "thr_fix_cart",
  checkoutA11y: "thr_checkout_a11y",
  onboarding: "thr_onboarding",
  bunMigration: "thr_bun_migration",
  unmanaged: "thr_plain_terminal",
  permission: "prm_redis_up",
  acme: "prj_acme",
  loginFlow: "thr_login_flow",
  billing: "thr_billing",
  loginAlt: "thr_login_alt",
} as const;

/** Mock workspace root (ADR 0003): a plain folder whose children `api/` and `web/` are git repositories. */
export const ACME_ROOT = "/Users/me/code/acme";

/**
 * Deterministic stand-in for `inputDigest` (the daemon uses SHA-256 of canonicalJson(toolInput)). The mock only
 * checks that a decision echoes it, like the daemon does (ADR 0002 D15).
 */
export function mockDigest(text: string): string {
  let h1 = 0x811c9dc5;
  let out = "";
  for (let round = 0; out.length < 64; round++) {
    for (let i = 0; i < text.length; i++) h1 = Math.imul(h1 ^ (text.charCodeAt(i) + round), 0x01000193) >>> 0;
    out += h1.toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}

function project(
  now: number,
  id: string,
  name: string,
  minutesAgo: number,
  pinned = false,
  kind: Project["kind"] = "repo",
): Project {
  return { id, name, repoPath: `/Users/me/code/${name}`, kind, createdAt: ago(now, minutesAgo), pinned };
}

/** `lane_` + 16 hex, like the daemon's sha256(worktreePath) ids (deterministic stand-in hash). */
export function mockLaneId(worktreePath: string): string {
  return `lane_${mockDigest(worktreePath).slice(0, 16)}`;
}

function lane(
  now: number,
  p: Pick<Lane, "repo" | "branch" | "worktreePath"> & Partial<Lane>,
  minutesAgo: number,
  projectId: string = SEED_IDS.acme,
): Lane {
  return {
    id: mockLaneId(p.worktreePath),
    projectId,
    head: mockDigest(p.worktreePath + p.branch).slice(0, 40),
    updatedAt: ago(now, minutesAgo),
    ...p,
  };
}

export function sessionIdFor(threadId: string): string {
  return `ses_${threadId.slice(4)}_1`;
}

function thread(
  now: number,
  p: Partial<Thread> & Pick<Thread, "id" | "projectId" | "title" | "status">,
  minutesAgo: number,
): Thread {
  const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const session = sessionIdFor(p.id);
  const worktreePath = p.worktreePath ?? `/Users/me/.ccx/worktrees/${slug}`;
  return {
    kind: "issue",
    worktreePath,
    branch: `ccx/${slug}`,
    cwd: worktreePath,
    tmuxWindow: p.id,
    pinned: false,
    sessionIds: [session],
    activeSessionId: session,
    createdAt: ago(now, minutesAgo),
    updatedAt: ago(now, Math.max(0, minutesAgo - 5)),
    ...p,
  };
}

/** Workspace thread (ADR 0003): claude runs at the workspace root; no ccx worktree, no branch. */
function workspaceThread(
  now: number,
  p: Partial<Thread> & Pick<Thread, "id" | "title" | "status">,
  minutesAgo: number,
): Thread {
  const { worktreePath: _w, branch: _b, ...t } = thread(now, { projectId: SEED_IDS.acme, ...p }, minutesAgo);
  return { ...t, cwd: ACME_ROOT };
}

function session(now: number, t: Thread, minutesAgo: number): Session {
  return {
    id: t.activeSessionId ?? sessionIdFor(t.id),
    threadId: t.id,
    cwd: t.cwd ?? t.worktreePath ?? "",
    source: t.kind === "fork" ? "fork" : "startup",
    startedAt: ago(now, minutesAgo),
    transcriptPath: `/Users/me/.claude/projects/mock/${t.activeSessionId}.jsonl`,
    ...(t.parentThreadId ? { parentSessionId: sessionIdFor(t.parentThreadId), parentVia: "fork" as const } : {}),
  };
}

function agent(
  now: number,
  a: Pick<Agent, "id" | "threadId" | "kind" | "label" | "status"> & Partial<Agent>,
  startedMinutesAgo: number,
  endedMinutesAgo?: number,
): Agent {
  return {
    sessionId: sessionIdFor(a.threadId),
    startedAt: ago(now, startedMinutesAgo),
    ...(endedMinutesAgo !== undefined ? { endedAt: ago(now, endedMinutesAgo) } : {}),
    ...(a.kind === "subagent" && a.status !== "starting"
      ? {
          agentId: `agt_${a.id.slice(6)}`,
          agentType: "general-purpose",
          transcriptPath: `/Users/me/.claude/projects/mock/subagents/agent-agt_${a.id.slice(6)}.jsonl`,
        }
      : {}),
    ...a,
  };
}

export function statusline(
  threadId: string,
  updatedAt: number,
  fields: Omit<Statusline, "threadId" | "raw" | "updatedAt">,
): Statusline {
  return { threadId, updatedAt, raw: {}, ...fields };
}

export function seedState(now: number): DaemonState {
  const I = SEED_IDS;
  const projects = [
    project(now, I.undercut, "undercut", 60 * 24 * 3, true),
    project(now, I.storefront, "storefront", 60 * 24 * 9),
    project(now, I.acme, "acme", 60 * 24 * 2, false, "workspace"),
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
        permissionMode: "default",
        pinned: true,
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
        forkPointMessageUuid: "msg_feat_auth_0014",
        forkPointMessageIndex: 14,
        permissionMode: "default",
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
        status: "dormant",
        parentThreadId: I.tryRedis,
        forkPointMessageUuid: "msg_try_redis_0006",
        forkPointMessageIndex: 6,
      },
      40,
    ),
    thread(
      now,
      { id: I.docsPass, projectId: I.undercut, title: "docs pass", kind: "task", status: "exited", exitCode: 0 },
      70,
    ),
    thread(now, { id: I.fixCart, projectId: I.storefront, title: "fix-cart", status: "done" }, 600),
    thread(
      now,
      { id: I.bunMigration, projectId: I.storefront, title: "migrate to bun", kind: "task", status: "failed" },
      200,
    ),
    thread(
      now,
      {
        id: I.checkoutA11y,
        projectId: I.storefront,
        title: "checkout a11y",
        kind: "task",
        status: "needs_input",
        permissionMode: "plan",
      },
      300,
    ),
    thread(
      now,
      {
        id: I.onboarding,
        projectId: I.storefront,
        title: "onboarding flow",
        status: "needs_input",
        awaitingTrust: true,
      },
      12,
    ),
    thread(
      now,
      {
        id: I.unmanaged,
        projectId: I.storefront,
        title: "session from a plain terminal",
        status: "idle",
        unmanaged: true,
        tmuxWindow: "",
        worktreePath: "/Users/me/code/storefront",
        branch: "main",
      },
      30,
    ),
    workspaceThread(
      now,
      { id: I.loginFlow, title: "login flow", status: "working", statusNote: "api + web on feat/login" },
      55,
    ),
    workspaceThread(
      now,
      {
        id: I.loginAlt,
        title: "login flow, magic links",
        kind: "fork",
        status: "idle",
        parentThreadId: I.loginFlow,
        forkPointMessageUuid: "msg_login_flow_0009",
        forkPointMessageIndex: 9,
      },
      20,
    ),
    workspaceThread(now, { id: I.billing, title: "billing cleanup", kind: "task", status: "idle" }, 140),
  ];
  const sessions = threads.map((t) => session(now, t, (now - t.createdAt) / 60_000));
  const agents: Agent[] = [
    agent(now, { id: "toolu_e2e", threadId: I.featAuth, kind: "subagent", label: "e2e", status: "running" }, 2),
    agent(now, { id: "toolu_reruns", threadId: I.featAuth, kind: "subagent", label: "reruns", status: "running" }, 0.6),
    agent(
      now,
      { id: "toolu_typecheck", threadId: I.featAuth, kind: "subagent", label: "typecheck", status: "starting" },
      0.1,
    ),
    agent(
      now,
      {
        id: "toolu_dev",
        threadId: I.featAuth,
        kind: "shell",
        label: "bun run dev",
        status: "running",
        backgroundTaskId: "b1f2e3d4a",
      },
      14,
    ),
    agent(now, { id: "toolu_lint", threadId: I.featAuth, kind: "subagent", label: "lint", status: "done" }, 30, 27),
    agent(
      now,
      { id: "toolu_schema", threadId: I.featAuth, kind: "subagent", label: "schema audit", status: "done" },
      50,
      41,
    ),
    agent(
      now,
      { id: "toolu_flaky", threadId: I.featAuth, kind: "subagent", label: "flaky repro", status: "failed" },
      70,
      66,
    ),
    agent(now, { id: "toolu_bench", threadId: I.tryRedis, kind: "subagent", label: "bench", status: "done" }, 20, 12),
    agent(
      now,
      {
        id: "toolu_storybook",
        threadId: I.checkoutA11y,
        kind: "shell",
        label: "bun run storybook",
        status: "interrupted",
      },
      90,
      75,
    ),
    agent(
      now,
      { id: "toolu_axe", threadId: I.checkoutA11y, kind: "subagent", label: "axe scan", status: "interrupted" },
      80,
      75,
    ),
    agent(
      now,
      {
        id: "toolu_watch",
        threadId: I.checkoutA11y,
        kind: "shell",
        label: "bun test --watch",
        status: "stopped",
        exitCode: 143,
      },
      60,
      58,
    ),
  ];
  const t = ago(now, 0.2);
  const limits = { limit5hPct: 37, limit7dPct: 12 };
  const statuslines = [
    statusline(I.featAuth, t, { model: "Opus", contextPct: 42, contextTokens: 84_000, costUsd: 3.18, ...limits }),
    statusline(I.tryRedis, t, { model: "Opus", contextPct: 61, contextTokens: 122_000, costUsd: 1.04, ...limits }),
    statusline(I.redisCluster, ago(now, 40), { model: "Sonnet", contextPct: 18, contextTokens: 36_000, costUsd: 0.22 }),
    statusline(I.docsPass, ago(now, 66), { model: "Sonnet", contextPct: 74, contextTokens: 148_000, costUsd: 2.41 }),
    statusline(I.checkoutA11y, t, {
      model: "Opus",
      contextPct: 93,
      contextTokens: 186_000,
      costUsd: 4.9,
      limit5hPct: 9,
      limit7dPct: 21,
    }),
    // API-key / GLM / Bedrock backends: no subscription limits, often no cost (fixtures/poc/statusline-stdin.api-backend.json).
    statusline(I.loginFlow, t, { model: "glm-4.6", contextPct: 23, contextTokens: 46_000 }),
    // Backend that reports only a model id: every meter stays hidden.
    statusline(I.billing, ago(now, 30), { model: "example-backend-model" }),
  ];
  const toolInput = { command: "docker compose up -d redis", description: "Start the Redis container" };
  const createdAt = ago(now, 1);
  const permissions: PermissionRequest[] = [
    {
      id: I.permission,
      threadId: I.tryRedis,
      sessionId: sessionIdFor(I.tryRedis),
      toolName: "Bash",
      toolInput,
      inputDigest: mockDigest(JSON.stringify(toolInput)),
      summary: "docker compose up -d redis",
      permissionMode: "default",
      createdAt,
      expiresAt: createdAt + 580_000,
      status: "pending",
    },
  ];
  const lanes = seedLanes(now);
  return { projects, threads, sessions, agents, statuslines, permissions, lanes, seq: 0 };
}

/**
 * Lanes of the `acme` workspace: two owned by "login flow" (one dirty, one with a PR), one owned by "billing cleanup"
 * that "login flow" also touched (conflict warning, see `seedConflicts`), and one nobody claimed.
 */
export function seedLanes(now: number): Lane[] {
  const wt = (repo: string, name: string) => `${ACME_ROOT}/${repo}/.worktrees/${name}`;
  return [
    lane(
      now,
      {
        repo: `${ACME_ROOT}/api`,
        branch: "feat/login",
        base: "main",
        worktreePath: wt("api", "feat-login"),
        threadId: SEED_IDS.loginFlow,
        dirty: true,
      },
      3,
    ),
    lane(
      now,
      {
        repo: `${ACME_ROOT}/web`,
        branch: "feat/login",
        base: "main",
        worktreePath: wt("web", "feat-login"),
        threadId: SEED_IDS.loginFlow,
        dirty: false,
      },
      9,
    ),
    lane(
      now,
      {
        repo: `${ACME_ROOT}/api`,
        branch: "fix/billing-rounding",
        base: "main",
        worktreePath: wt("api", "billing"),
        threadId: SEED_IDS.billing,
        dirty: true,
      },
      25,
    ),
    lane(now, { repo: `${ACME_ROOT}/web`, branch: "HEAD", worktreePath: wt("web", "spike"), dirty: false }, 300),
  ];
}

/** `lane.conflict` warnings the mock announces on connect: two live threads in the billing lane. */
export function seedConflicts(lanes: Lane[]): Array<{ lane: Lane; threadIds: [string, string] }> {
  const billing = lanes.find((l) => l.threadId === SEED_IDS.billing);
  return billing ? [{ lane: billing, threadIds: [SEED_IDS.billing, SEED_IDS.loginFlow] }] : [];
}

type Draft = { kind: TranscriptMessage["kind"] } & Record<string, unknown>;

/** Scripted subagent transcripts; the mock streams them out over time for running agents. */
export function seedTranscript(agent: Agent, label: string): TranscriptMessage[] {
  const t0 = agent.startedAt;
  const id = agent.agentId ?? agent.id;
  const tool = `${agent.id}_tool`;
  const scripts: Record<string, Draft[]> = {
    e2e: [
      {
        kind: "user",
        text: "Run the auth e2e suite against the dev server and report any failures with the failing assertion.",
      },
      {
        kind: "thinking",
        text: "The dev server is already running on :3000 (background shell). Run only the auth specs first, then widen if they pass.",
      },
      {
        kind: "tool_use",
        toolUseId: `${tool}_1`,
        name: "Bash",
        input: { command: "bun test e2e/auth --reporter=dot", timeout: 120000 },
      },
      {
        kind: "tool_result",
        toolUseId: `${tool}_1`,
        isError: true,
        content:
          "e2e/auth/refresh.spec.ts:\n  ✗ refreshes an expired access token\n    expected 200, received 401\n\n14 pass, 1 fail",
      },
      {
        kind: "tool_use",
        toolUseId: `${tool}_2`,
        name: "Read",
        input: { file_path: "src/auth/refresh.ts", offset: 20, limit: 40 },
      },
      {
        kind: "tool_result",
        toolUseId: `${tool}_2`,
        isError: false,
        content:
          '22  export async function refresh(token: string) {\n23    const res = await fetch(`${API}/token`, {\n24      method: "POST",\n25      body: JSON.stringify({ token }),\n26    });',
      },
      {
        kind: "assistant_text",
        text: "1 failure: `refresh.spec.ts › refreshes an expired access token` gets 401. `refresh()` posts the token in the body but the endpoint expects it in the `Authorization` header.",
      },
    ],
    reruns: [
      { kind: "user", text: "Re-run the 3 flaky unit tests 20x each and tell me which ones are actually flaky." },
      {
        kind: "tool_use",
        toolUseId: `${tool}_1`,
        name: "Bash",
        input: { command: "for i in $(seq 20); do bun test src/session --bail; done" },
      },
      { kind: "tool_result", toolUseId: `${tool}_1`, isError: false, content: "20/20 runs passed" },
      { kind: "thinking", text: "session tests are stable; next the clock-dependent ones." },
      { kind: "assistant_text", text: "`src/session` is stable over 20 runs. Moving on to `src/clock`." },
    ],
  };
  const drafts = scripts[label] ?? [
    { kind: "user", text: `Task: ${label}` },
    { kind: "thinking", text: "Plan: scan the relevant files, then summarize." },
    { kind: "tool_use", toolUseId: `${tool}_1`, name: "Grep", input: { pattern: "TODO", path: "src" } },
    {
      kind: "tool_result",
      toolUseId: `${tool}_1`,
      isError: false,
      content: "src/auth/session.ts:41: // TODO: rotate keys\nsrc/api/client.ts:12: // TODO: retry on 503",
    },
    { kind: "assistant_text", text: `Done with ${label}: found 2 TODOs worth tracking.` },
  ];
  let parent: string | undefined;
  return drafts.map((d, i) => {
    const uuid = `${id}_m${i + 1}`;
    const m = {
      ...d,
      uuid,
      sessionId: agent.sessionId,
      agentId: id,
      ts: t0 + i * 4_000,
      ...(parent ? { parentUuid: parent } : {}),
    };
    parent = uuid;
    return m as TranscriptMessage;
  });
}

/** Labels the simulation picks from when spawning new subagents. */
export const SPAWN_LABELS = ["explore", "typecheck", "docs", "migrations", "perf"];
