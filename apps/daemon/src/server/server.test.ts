import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  type CreateProjectResponse,
  type CreateThreadResponse,
  type ErrorResponse,
  type ForkThreadResponse,
  type PermissionDecisionResponse,
  ROUTES,
  routePath,
  type StateSnapshot,
  type UpdateThreadResponse,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import { FakeHookIngest, FakePermissionBroker, FakeThreadService, fakeThread } from "./fake";
import { createFetchHandler, type RunningServer, STATUSLINE_PATH, startServer, THREAD_ID_HEADER } from "./index";

const TOKEN = "t".repeat(43);
const LANE = "lane_0123456789abcdef";
const AUTH = { authorization: `Bearer ${TOKEN}` };

let bus: InMemoryEventBus;
let threads: FakeThreadService;
let hooks: FakeHookIngest;
let perms: FakePermissionBroker;
let srv: RunningServer;
let base: string;
let logged: string[];

beforeAll(() => {
  bus = new InMemoryEventBus();
  threads = new FakeThreadService(bus);
  hooks = new FakeHookIngest();
  perms = new FakePermissionBroker();
  logged = [];
  srv = startServer({
    hostnames: ["127.0.0.1"],
    port: 0,
    token: TOKEN,
    bus,
    threads,
    hooks,
    permissions: perms,
    version: "9.9.9",
    log: (m) => logged.push(m),
  });
  base = srv.urls[0] as string;
});
afterAll(() => srv.stop());
beforeEach(() => {
  threads.calls.length = 0;
  threads.threads.clear();
  threads.threads.set("thr_a", fakeThread("thr_a"));
  hooks.received.length = 0;
});

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = AUTH) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

/** Every route the server exposes, with a valid body so only auth can fail. */
const ALL: Array<[string, string, unknown?]> = [
  [ROUTES.health.method, ROUTES.health.path],
  [ROUTES.folderAccess.method, ROUTES.folderAccess.path],
  [ROUTES.prerequisites.method, ROUTES.prerequisites.path],
  [ROUTES.state.method, ROUTES.state.path],
  [ROUTES.events.method, ROUTES.events.path],
  [ROUTES.createProject.method, ROUTES.createProject.path, { repoPath: "/tmp/repo" }],
  [ROUTES.createThread.method, ROUTES.createThread.path, { projectId: "prj_1" }],
  [ROUTES.updateProject.method, routePath("updateProject", { id: "prj_01test" }), { name: "n" }],
  [ROUTES.deleteProject.method, routePath("deleteProject", { id: "prj_01test" })],
  [ROUTES.updateThread.method, routePath("updateThread", { id: "thr_a" }), { title: "t" }],
  [ROUTES.openThread.method, routePath("openThread", { id: "thr_a" })],
  [ROUTES.prompt.method, routePath("prompt", { id: "thr_a" }), { text: "hi" }],
  [ROUTES.interruptThread.method, routePath("interruptThread", { id: "thr_a" })],
  [ROUTES.viewAgent.method, routePath("viewAgent", { id: "thr_a" }), {}],
  [ROUTES.agents.method, ROUTES.agents.path],
  [ROUTES.handoffPreview.method, `${routePath("handoffPreview", { id: "thr_a" })}?to=codex`],
  [ROUTES.handoff.method, routePath("handoff", { id: "thr_a" }), { to: "codex", digest: "d" }],
  [ROUTES.undoHandoff.method, routePath("undoHandoff", { id: "thr_a" })],
  [ROUTES.models.method, ROUTES.models.path],
  [ROUTES.setModel.method, routePath("setModel", { id: "thr_a" }), { effort: "high" }],
  [ROUTES.fork.method, routePath("fork", { id: "thr_a" }), {}],
  [ROUTES.deleteThread.method, routePath("deleteThread", { id: "thr_a" })],
  [ROUTES.threadDeletePreview.method, routePath("threadDeletePreview", { id: "thr_a" })],
  [ROUTES.projectDeletePreview.method, routePath("projectDeletePreview", { id: "thr_a" })],
  [ROUTES.projectBranches.method, routePath("projectBranches", { id: "thr_a" })],
  [ROUTES.projectWorktrees.method, routePath("projectWorktrees", { id: "thr_a" })],
  [ROUTES.projectGroups.method, routePath("projectGroups", { id: "thr_a" })],
  [ROUTES.createGroup.method, routePath("createGroup", { id: "thr_a" }), { name: "g" }],
  [ROUTES.updateGroup.method, routePath("updateGroup", { id: "thr_a" }), { collapsed: true }],
  [ROUTES.deleteGroup.method, routePath("deleteGroup", { id: "thr_a" })],
  [ROUTES.threadTerminals.method, routePath("threadTerminals", { id: "thr_a" })],
  [ROUTES.createTerminal.method, routePath("createTerminal", { id: "thr_a" }), {}],
  [ROUTES.updateTerminal.method, routePath("updateTerminal", { id: "thr_a" }), { title: "t" }],
  [ROUTES.deleteTerminal.method, routePath("deleteTerminal", { id: "thr_a" })],
  [ROUTES.terminalPty.method, routePath("terminalPty", { id: "thr_a" })],
  [ROUTES.renameBranch.method, routePath("renameBranch", { id: "thr_a" }), { name: "x" }],
  [ROUTES.moveWorktree.method, routePath("moveWorktree", { id: "thr_a" }), {}],
  [ROUTES.trustThread.method, routePath("trustThread", { id: "thr_a" })],
  [ROUTES.threadChanges.method, routePath("threadChanges", { id: "thr_a" })],
  [ROUTES.threadFolder.method, routePath("threadFolder", { id: "thr_a" })],
  [ROUTES.transcript.method, routePath("transcript", { id: "thr_a" })],
  [ROUTES.media.method, routePath("media", { id: "thr_a" })],
  [ROUTES.history.method, routePath("history", { id: "thr_a" })],
  [ROUTES.scrollPosition.method, routePath("scrollPosition", { id: "thr_a" })],
  [ROUTES.scroll.method, routePath("scroll", { id: "thr_a" }), { to: "live" }],
  [ROUTES.adoptThread.method, routePath("adoptThread", { id: "thr_a" })],
  [ROUTES.adoptCheck.method, routePath("adoptCheck", { id: "thr_a" })],
  [ROUTES.outsideSessions.method, ROUTES.outsideSessions.path],
  [ROUTES.claudeSettings.method, ROUTES.claudeSettings.path],
  [ROUTES.usage.method, ROUTES.usage.path],
  [ROUTES.usageLimits.method, ROUTES.usageLimits.path],
  [ROUTES.setClaudeSettings.method, ROUTES.setClaudeSettings.path, { skipPermissions: true, skipLastChecks: false }],
  [ROUTES.setOutsideSessions.method, ROUTES.setOutsideSessions.path, { enabled: true }],
  [ROUTES.takeoverThread.method, routePath("takeoverThread", { id: "thr_a" })],
  [ROUTES.pty.method, routePath("pty", { id: "thr_a" })],
  [ROUTES.sizeControl.method, routePath("sizeControl", { id: "thr_a" })],
  [ROUTES.giveSizeControl.method, routePath("giveSizeControl", { id: "thr_a" }), { clientId: "pty-1" }],
  [ROUTES.lanes.method, ROUTES.lanes.path],
  [ROUTES.laneShell.method, routePath("laneShell", { id: LANE })],
  [ROUTES.lanePty.method, routePath("lanePty", { id: LANE })],
  [
    ROUTES.decidePermission.method,
    routePath("decidePermission", { id: "prm_1" }),
    { decision: "allow", threadId: "thr_a", inputDigest: "0".repeat(64) },
  ],
  [ROUTES.pairingOffer.method, ROUTES.pairingOffer.path],
  [ROUTES.pairingCancel.method, ROUTES.pairingCancel.path],
  [ROUTES.pairingClaim.method, ROUTES.pairingClaim.path, { code: "0000-0000", deviceName: "x" }],
  [ROUTES.pairingPoll.method, ROUTES.pairingPoll.path, { pollToken: "x" }],
  [ROUTES.pairingPending.method, ROUTES.pairingPending.path],
  [ROUTES.pairingApprove.method, routePath("pairingApprove", { id: "thr_a" })],
  [ROUTES.pairingDeny.method, routePath("pairingDeny", { id: "thr_a" })],
  [ROUTES.devices.method, ROUTES.devices.path],
  [ROUTES.getJob.method, routePath("getJob", { id: "thr_a" })],
  [ROUTES.revokeDevice.method, routePath("revokeDevice", { id: "thr_a" })],
  [ROUTES.fsList.method, `${ROUTES.fsList.path}?path=~`],
  [ROUTES.fsStat.method, `${ROUTES.fsStat.path}?path=~`],
  [ROUTES.fsFile.method, `${ROUTES.fsFile.path}?path=~`],
  [ROUTES.upload.method, `${ROUTES.upload.path}?name=x`],
  [ROUTES.hooks.method, ROUTES.hooks.path, { hookEvent: "Stop", threadId: "thr_a", payload: {} }],
  ["POST", "/v1/hooks/Stop", {}],
  ["POST", STATUSLINE_PATH, {}],
  ["GET", "/v1/nope"],
  ["GET", "/"],
];

describe("auth", () => {
  test("covers every ROUTES entry", () => {
    const covered = new Set(ALL.map(([m, p]) => `${m} ${p.split("?")[0]}`));
    for (const name of Object.keys(ROUTES) as Array<keyof typeof ROUTES>) {
      const path = ROUTES[name].path.includes(":")
        ? routePath(name, {
            id:
              name === "decidePermission"
                ? "prm_1"
                : name.startsWith("lane")
                  ? LANE
                  : name.endsWith("Project")
                    ? "prj_01test"
                    : "thr_a",
            event: "Stop",
          })
        : ROUTES[name].path;
      expect(covered.has(`${ROUTES[name].method} ${path}`), name).toBe(true);
    }
  });

  const bad: Array<[string, Record<string, string>]> = [
    ["no header", {}],
    ["wrong token", { authorization: "Bearer nope" }],
    ["token prefix", { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
    ["basic scheme", { authorization: `Basic ${TOKEN}` }],
    ["subprotocol without upgrade", { "sec-websocket-protocol": `ccx.bearer.${TOKEN}` }],
  ];
  for (const [label, headers] of bad) {
    test(`401 on every route: ${label}`, async () => {
      for (const [method, path, body] of ALL) {
        const res = await call(method, path, body, headers);
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain("Bearer");
        expect(await res.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
      }
      expect(threads.calls).toEqual([]);
      expect(hooks.received).toEqual([]);
    });
  }

  test("C11: a token in the query string is refused (400), even next to a valid header", async () => {
    const res = await call("GET", `/v1/state?token=${TOKEN}`, undefined, {});
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(TOKEN);
    expect((await call("GET", "/v1/state?access_token=x")).status).toBe(400);
    expect((await call("GET", "/v1/state?since=1")).status).toBe(200);
  });

  test("C6: Host must be loopback (DNS rebinding) → 421", async () => {
    const res = await fetch(`${base}/v1/state`, { headers: { ...AUTH, host: "evil.example:47800" } });
    expect(res.status).toBe(421);
    const ok = await fetch(`${base}/v1/state`, { headers: { ...AUTH, host: `localhost:${srv.port}` } });
    expect(ok.status).toBe(200);
  });

  test("C6: a foreign Origin is refused (403), on plain requests and WS upgrades", async () => {
    const evil = { ...AUTH, origin: "https://evil.example" };
    expect((await call("GET", "/v1/state", undefined, evil)).status).toBe(403);
    const ws = await fetch(`${base}${ROUTES.events.path}`, {
      headers: {
        ...evil,
        upgrade: "websocket",
        connection: "upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    expect(ws.status).toBe(403);
    for (const origin of ["http://localhost:1420", "http://127.0.0.1:8080"]) {
      expect((await call("GET", "/v1/state", undefined, { ...AUTH, origin })).status, origin).toBe(200);
    }
    for (const origin of ["tauri://localhost", "http://tauri.localhost"]) {
      expect((await call("GET", "/v1/state", undefined, { ...AUTH, origin })).status, origin).toBe(403);
    }
  });

  test("401 body never echoes the presented token", async () => {
    const res = await call("GET", "/v1/state", undefined, { authorization: "Bearer secret-guess" });
    expect(await res.text()).not.toContain("secret-guess");
  });
});

describe("routes", () => {
  test("health says service running vs ready to start Claude; POST /v1/prerequisites rechecks", async () => {
    let n = 0;
    const p = {
      tmux: { name: "tmux" as const, ok: true },
      claude: { name: "claude" as const, ok: true, signedIn: false },
      git: { name: "git" as const, ok: true },
      checkedAt: 1,
    };
    const handler = createFetchHandler({
      token: TOKEN,
      threads: new FakeThreadService(new InMemoryEventBus()),
      health: { version: "x", startedAt: 0 },
      prerequisites: {
        get: () => (n > 0 ? p : undefined),
        refresh: async () => {
          n++;
          return p;
        },
      },
    });
    const srv = { upgrade: () => true, timeout: () => {} } as unknown as Parameters<typeof handler>[1];
    const at = (method: string, path: string) =>
      handler(new Request(`http://127.0.0.1:1${path}`, { method, headers: AUTH }), srv);
    expect(await (await at("GET", ROUTES.health.path))?.json()).toMatchObject({
      ready: { service: true, claude: false },
    });
    const res = await at("POST", ROUTES.prerequisites.path);
    expect(await res?.json()).toEqual({ prerequisites: p, ready: { service: true, claude: false } });
    expect(await (await at("GET", ROUTES.health.path))?.json()).toMatchObject({ prerequisites: p });
  });

  test("history: query parameters are parsed and checked", async () => {
    const seen: unknown[] = [];
    const handler = createFetchHandler({
      token: TOKEN,
      threads: new FakeThreadService(new InMemoryEventBus()),
      health: { version: "x", startedAt: 0 },
      history: {
        search: async (id, q) => {
          seen.push([id, q]);
          const position = { threadId: id, live: true, offset: 0, historySize: 0, paneHeight: 24, topLine: 0 };
          return { threadId: id, query: q.q, regex: false, lines: 0, matches: [], truncated: false, position };
        },
        position: async () => Promise.reject(new Error("unused")),
        scroll: async () => Promise.reject(new Error("unused")),
      },
    });
    const srv = { upgrade: () => true, timeout: () => {} } as unknown as Parameters<typeof handler>[1];
    const get = (query: string) =>
      handler(
        new Request(`http://127.0.0.1:1${routePath("history", { id: "thr_a" })}${query}`, { headers: AUTH }),
        srv,
      );
    expect((await get("?q=npm%20ERR&regex=true&case=1&limit=5&context=0"))?.status).toBe(200);
    expect(seen).toEqual([["thr_a", { q: "npm ERR", regex: true, caseSensitive: true, limit: 5, context: 0 }]]);
    expect((await get(""))?.status).toBe(400);
    expect((await get("?q=x&limit=99999"))?.status).toBe(400);
    expect((await get("?q=x&regex=maybe"))?.status).toBe(400);
  });

  test("delete preview passes ?force and changes nothing", async () => {
    const res = await call("GET", `${routePath("threadDeletePreview", { id: "thr_a" })}?force=true`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      threadId: "thr_a",
      mainRepoTouched: false,
      processes: [{ what: "shell" }],
    });
    expect(threads.calls).toEqual([{ method: "previewDeleteThread", args: ["thr_a", { force: true }] }]);
    expect(threads.threads.has("thr_a")).toBe(true);
    expect((await call("GET", routePath("projectDeletePreview", { id: "prj_01test" }))).status).toBe(501);
  });

  test("GET /v1/health", async () => {
    const res = await call("GET", "/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      version: "9.9.9",
      pid: process.pid,
      startedAt: expect.any(Number),
      executable: process.execPath,
    });
  });

  test("GET /v1/state returns the ThreadService snapshot", async () => {
    const res = await call("GET", "/v1/state");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as StateSnapshot;
    expect(body.threads.map((t) => t.id)).toEqual(["thr_a"]);
    expect(body.seq).toBe(bus.lastSeq);
  });

  test("POST /v1/threads → 201 and delegates", async () => {
    const res = await call("POST", "/v1/threads", { repoPath: "/tmp/repo", title: "x", prompt: "go" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as CreateThreadResponse).thread.title).toBe("x");
    expect(threads.calls[0]).toEqual({
      method: "createThread",
      args: [{ repoPath: "/tmp/repo", title: "x", prompt: "go" }],
    });
  });

  test("POST /v1/threads validation", async () => {
    const cases: unknown[] = [
      {},
      { projectId: "p", repoPath: "/r" },
      { repoPath: "relative/path" },
      { projectId: "p", kind: "fork" },
      { projectId: "p", extra: 1 },
      { projectId: 5 },
      [],
      "null",
    ];
    for (const body of cases) {
      const res = await call("POST", "/v1/threads", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as ErrorResponse).error.code).toBe("bad_request");
    }
    expect(threads.calls).toEqual([]);
  });

  test("malformed JSON, wrong content-type, oversize body → 400", async () => {
    expect((await call("POST", "/v1/threads", "{nope")).status).toBe(400);
    const textCt = await fetch(`${base}/v1/threads`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "text/plain" },
      body: JSON.stringify({ projectId: "p" }),
    });
    expect(textCt.status).toBe(400);
    const big = await call("POST", "/v1/hooks", {
      hookEvent: "Stop",
      threadId: "thr_a",
      payload: { x: "y".repeat(5 * 1024 * 1024) },
    });
    expect([400, 413]).toContain(big.status);
    expect(hooks.received).toEqual([]);
  });

  test("POST /v1/threads/:id/interrupt", async () => {
    const res = await call("POST", routePath("interruptThread", { id: "thr_a" }));
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(threads.calls[0]).toEqual({ method: "interruptThread", args: ["thr_a"] });
    expect((await call("POST", routePath("interruptThread", { id: "thr_missing" }))).status).toBe(404);
  });

  test("POST /v1/threads/:id/prompt", async () => {
    const res = await call("POST", routePath("prompt", { id: "thr_a" }), { text: "hello\nworld", submit: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, delivery: "submitted" });
    expect(threads.calls[0]).toEqual({
      method: "sendPrompt",
      args: ["thr_a", { text: "hello\nworld", submit: false }],
    });
    expect((await call("POST", routePath("prompt", { id: "thr_a" }), {})).status).toBe(400);
    expect((await call("POST", routePath("prompt", { id: "thr_missing" }), { text: "x" })).status).toBe(404);
  });

  test("POST /v1/threads/:id/fork (empty body allowed)", async () => {
    const res = await fetch(`${base}${routePath("fork", { id: "thr_a" })}`, { method: "POST", headers: AUTH });
    expect(res.status).toBe(201);
    expect(((await res.json()) as ForkThreadResponse).thread.parentThreadId).toBe("thr_a");
    expect((await call("POST", routePath("fork", { id: "thr_a" }), { branch: "b" })).status).toBe(400);
    expect((await call("POST", routePath("fork", { id: "thr_a" }), { worktree: true, branch: "b" })).status).toBe(201);
  });

  test("X-Ccx-Thread-Id on create/fork marks an MCP spawn (ADR 0002 D17)", async () => {
    const mcp = { ...AUTH, [THREAD_ID_HEADER]: "thr_a" };
    expect((await call("POST", "/v1/threads", { projectId: "prj_1", prompt: "go" }, mcp)).status).toBe(201);
    expect((await call("POST", routePath("fork", { id: "thr_a" }), { title: "f" }, mcp)).status).toBe(201);
    expect(threads.calls).toEqual([
      { method: "createThread", args: [{ projectId: "prj_1", prompt: "go" }, { spawnedBy: "thr_a" }] },
      { method: "forkThread", args: ["thr_a", { title: "f" }, { spawnedBy: "thr_a" }] },
    ]);
    const bad = await call("POST", "/v1/threads", { projectId: "prj_1" }, { ...AUTH, [THREAD_ID_HEADER]: "../x" });
    expect(bad.status).toBe(400);
  });

  test("X-Ccx-Thread-Id on a prompt is a message between threads; reportBack needs that caller", async () => {
    const mcp = { ...AUTH, [THREAD_ID_HEADER]: "thr_a" };
    const got: unknown[] = [];
    const s = startServer({
      hostnames: ["127.0.0.1"],
      port: 0,
      token: TOKEN,
      bus,
      threads,
      messages: {
        send: async (...args) => {
          got.push(args);
          return { ok: true, delivery: "queued" };
        },
        expect: (to, about) => void got.push([to, about]),
        wasRead: () => {},
      },
    });
    const post = (path: string, body: unknown, headers: Record<string, string>) =>
      fetch(`${s.urls[0]}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const prompt = routePath("prompt", { id: "thr_b" });
      const res = await post(prompt, { text: "hi", reportBack: true }, mcp);
      expect(await res.json()).toEqual({ ok: true, delivery: "queued" });
      const made = await post("/v1/threads", { projectId: "prj_1", prompt: "go", reportBack: true }, mcp);
      const { thread } = (await made.json()) as CreateThreadResponse;
      expect(got).toEqual([
        ["thr_a", "thr_b", "hi", true],
        ["thr_a", thread.id],
      ]);
      expect(threads.calls.map((c) => c.method)).toEqual(["createThread"]);
      threads.calls.length = 0;
      expect((await post(prompt, { text: "hi", reportBack: true }, AUTH)).status).toBe(400);
      expect((await post("/v1/threads", { projectId: "prj_1", reportBack: true }, AUTH)).status).toBe(400);
      expect(threads.calls).toEqual([]);
    } finally {
      s.stop();
    }
    expect((await call("POST", routePath("prompt", { id: "thr_a" }), { text: "hi" }, mcp)).status).toBe(501);
  });

  test("PATCH /v1/threads/:id (MCP rename_thread / set_status_note)", async () => {
    const path = routePath("updateThread", { id: "thr_a" });
    const res = await call("PATCH", path, { title: "Fix cart", statusNote: "running e2e" });
    expect(res.status).toBe(200);
    const { thread } = (await res.json()) as UpdateThreadResponse;
    expect(thread).toMatchObject({ id: "thr_a", title: "Fix cart", statusNote: "running e2e" });
    const cleared = (await (await call("PATCH", path, { statusNote: null })).json()) as UpdateThreadResponse;
    expect("statusNote" in cleared.thread).toBe(false);
    for (const bad of [{}, { title: "" }, { title: "a\nb" }, { statusNote: 3 }, { pinned: "yes" }]) {
      expect((await call("PATCH", path, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await call("PATCH", routePath("updateThread", { id: "thr_missing" }), { title: "x" })).status).toBe(404);
  });

  test("PATCH icon: the user's from an app, Claude's from the MCP server (X-Ccx-Thread-Id)", async () => {
    const path = routePath("updateThread", { id: "thr_a" });
    const icon = async (headers?: Record<string, string>) => {
      const res = await call("PATCH", path, { icon: "auth" }, headers);
      expect(res.status).toBe(200);
      return ((await res.json()) as UpdateThreadResponse).thread.icon;
    };
    expect(await icon()).toEqual({ kind: "auth", setBy: "user" });
    expect(await icon({ ...AUTH, [THREAD_ID_HEADER]: "thr_a" })).toEqual({ kind: "auth", setBy: "claude" });
    for (const bad of ["", "Auth", "key.fill", "a b", 3, "x".repeat(41)]) {
      expect((await call("PATCH", path, { icon: bad })).status, String(bad)).toBe(400);
    }
    expect((await call("PATCH", path, { icon: "auth", iconSetBy: "user" })).status).toBe(400);
  });

  test("PATCH and DELETE /v1/projects/:id", async () => {
    const path = routePath("updateProject", { id: "prj_01test" });
    const res = await call("PATCH", path, { name: "Shop" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { project: { name: string } }).project.name).toBe("Shop");
    for (const bad of [{}, { name: "" }, { name: "a\nb" }, { repoPath: "/x" }]) {
      expect((await call("PATCH", path, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await call("PATCH", routePath("updateProject", { id: "prj_nope" }), { name: "x" })).status).toBe(404);
    const del = routePath("deleteProject", { id: "prj_01test" });
    expect((await call("DELETE", del)).status).toBe(409);
    const forced = await call("DELETE", `${del}?force=true`);
    expect(forced.status).toBe(200);
    expect(await forced.json()).toMatchObject({ projectId: "prj_01test", threads: [{ threadId: "thr_a" }] });
    expect(threads.calls.at(-1)).toEqual({ method: "deleteThread", args: ["thr_a", { force: false }] });
  });

  test("POST /v1/projects: 201 when registered, 200 when it already exists", async () => {
    const created = await call("POST", ROUTES.createProject.path, { repoPath: "/tmp/other", name: "o" });
    expect(created.status).toBe(201);
    expect(((await created.json()) as CreateProjectResponse).project.repoPath).toBe("/tmp/other");
    expect((await call("POST", ROUTES.createProject.path, { repoPath: "/tmp/repo" })).status).toBe(200);
    expect((await call("POST", ROUTES.createProject.path, { repoPath: "rel/path" })).status).toBe(400);
    expect((await call("POST", ROUTES.createProject.path, {})).status).toBe(400);
  });

  test("POST /v1/threads/:id/open", async () => {
    const res = await call("POST", routePath("openThread", { id: "thr_a" }));
    expect(res.status).toBe(200);
    expect(threads.calls[0]).toEqual({ method: "openThread", args: ["thr_a"] });
  });

  test("DELETE /v1/threads/:id with force parsing", async () => {
    const res = await call("DELETE", routePath("deleteThread", { id: "thr_a" }));
    expect(res.status).toBe(200);
    expect(threads.calls[0]).toEqual({ method: "deleteThread", args: ["thr_a", { force: false }] });
    threads.threads.set("thr_a", fakeThread("thr_a"));
    await call("DELETE", `${routePath("deleteThread", { id: "thr_a" })}?force=true`);
    expect(threads.calls[1]?.args[1]).toEqual({ force: true });
    expect((await call("DELETE", `${routePath("deleteThread", { id: "thr_a" })}?force=maybe`)).status).toBe(400);
  });

  test("DELETE /v1/threads/:id choices: body over query; preview takes the same query", async () => {
    const del = routePath("deleteThread", { id: "thr_a" });
    await call("DELETE", `${del}?removeWorktree=false&deleteBranch=1`);
    expect(threads.calls.at(-1)?.args[1]).toEqual({ force: false, removeWorktree: false, deleteBranch: true });
    threads.threads.set("thr_a", fakeThread("thr_a"));
    await call("DELETE", `${del}?removeWorktree=false`, { removeWorktree: true, discardChanges: true });
    expect(threads.calls.at(-1)?.args[1]).toEqual({ force: false, removeWorktree: true, discardChanges: true });
    threads.threads.set("thr_a", fakeThread("thr_a"));
    expect((await call("DELETE", del, { removeWorktree: "yes" })).status).toBe(400);
    expect((await call("DELETE", `${del}?deleteBranch=maybe`)).status).toBe(400);
    await call("GET", `${routePath("threadDeletePreview", { id: "thr_a" })}?removeWorktree=true&discardChanges=true`);
    expect(threads.calls.at(-1)).toEqual({
      method: "previewDeleteThread",
      args: ["thr_a", { force: false, removeWorktree: true, discardChanges: true }],
    });
  });

  test("branches, rename-branch and move-worktree routes", async () => {
    const res = await call("GET", `${routePath("projectBranches", { id: "prj_1" })}?q=feat&title=Fix%20it&limit=5`);
    expect(res.status).toBe(200);
    expect(threads.calls.at(-1)).toEqual({
      method: "listProjectBranches",
      args: ["prj_1", { q: "feat", title: "Fix it", limit: 5 }],
    });
    expect((await call("GET", `${routePath("projectBranches", { id: "prj_1" })}?limit=0`)).status).toBe(400);
    expect((await call("POST", routePath("renameBranch", { id: "thr_a" }), { name: "next" })).status).toBe(200);
    expect(threads.calls.at(-1)).toEqual({ method: "renameBranch", args: ["thr_a", "next"] });
    expect((await call("POST", routePath("renameBranch", { id: "thr_a" }), {})).status).toBe(400);
    expect((await call("POST", routePath("moveWorktree", { id: "thr_a" }))).status).toBe(200);
    expect(threads.calls.at(-1)).toEqual({ method: "moveWorktree", args: ["thr_a", undefined] });
  });

  test("service errors map to ErrorResponse; unknown errors are hidden", async () => {
    threads.failNext = new CcxError("branch_unmerged", "branch ccx/thr_a is not merged");
    const res = await call("DELETE", routePath("deleteThread", { id: "thr_a" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "branch_unmerged", message: "branch ccx/thr_a is not merged" } });

    threads.failNext = new Error("tmux exploded at /secret/path");
    const boom = await call("POST", routePath("prompt", { id: "thr_a" }), { text: "x" });
    expect(boom.status).toBe(500);
    const text = await boom.text();
    expect(text).not.toContain("/secret/path");
    expect(JSON.parse(text)).toEqual({ error: { code: "internal", message: "internal error" } });
    expect(logged.some((l) => l.includes("/v1/threads/thr_a/prompt"))).toBe(true);

    threads.failNext = new CcxError("internal", "git worktree add failed: hook exit 1");
    const told = await call("POST", routePath("prompt", { id: "thr_a" }), { text: "x" });
    expect(told.status).toBe(500);
    expect(await told.json()).toEqual({
      error: { code: "internal", message: "git worktree add failed: hook exit 1" },
    });
  });

  test("POST /v1/permissions/:id", async () => {
    const deny = { decision: "deny", threadId: "thr_1", inputDigest: "0".repeat(64), message: "no" } as const;
    const res = await call("POST", routePath("decidePermission", { id: "prm_1" }), deny);
    expect(res.status).toBe(200);
    expect(((await res.json()) as PermissionDecisionResponse).permission.status).toBe("denied");
    expect(perms.decisions.at(-1)).toEqual({ id: "prm_1", req: deny });
    expect((await call("POST", routePath("decidePermission", { id: "prm_1" }), { decision: "maybe" })).status).toBe(
      400,
    );
  });

  test("404 / 405 / malformed ids", async () => {
    expect((await call("GET", "/v1/nope")).status).toBe(404);
    expect((await call("GET", "/v1/state/")).status).toBe(404);
    expect((await call("POST", "/v1/threads/a.b/prompt", { text: "x" })).status).toBe(404);
    expect((await call("POST", "/v1/threads/%2e%2e/prompt", { text: "x" })).status).toBe(404);
    expect((await call("POST", "/v1/threads/a%3Ab/prompt", { text: "x" })).status).toBe(404);
    expect((await call("POST", "/v1/hooks/NotAHook", {})).status).toBe(404);
    const res = await call("PUT", "/v1/state");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect((await call("GET", "/v1/events")).status).toBe(400); // not an upgrade
    expect(threads.calls.filter((c) => c.method !== "snapshot")).toEqual([]);
  });
});

describe("hook ingest", () => {
  test("POST /v1/hooks with threadId in the body", async () => {
    const res = await call("POST", "/v1/hooks", {
      hookEvent: "UserPromptSubmit",
      threadId: "thr_a",
      payload: { prompt: "x" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(hooks.received).toEqual([{ hookEvent: "UserPromptSubmit", threadId: "thr_a", payload: { prompt: "x" } }]);
  });

  test("threadId from the header; mismatch → 400; absent = unmanaged session (accepted)", async () => {
    const ok = await call(
      "POST",
      "/v1/hooks",
      { hookEvent: "Stop", payload: {} },
      { ...AUTH, [THREAD_ID_HEADER]: "thr_a" },
    );
    expect(ok.status).toBe(200);
    expect(hooks.received[0]?.threadId).toBe("thr_a");
    const mismatch = await call(
      "POST",
      "/v1/hooks",
      { hookEvent: "Stop", threadId: "thr_b", payload: {} },
      { ...AUTH, [THREAD_ID_HEADER]: "thr_a" },
    );
    expect(mismatch.status).toBe(400);
    expect((await call("POST", "/v1/hooks", { hookEvent: "Stop", payload: {} })).status).toBe(200);
    expect(hooks.received[1]).toEqual({ hookEvent: "Stop", payload: {} });
    expect((await call("POST", "/v1/hooks", { hookEvent: "Stop", threadId: "a b", payload: {} })).status).toBe(400);
    expect((await call("POST", "/v1/hooks", { hookEvent: "Bogus", threadId: "thr_a", payload: {} })).status).toBe(400);
    expect((await call("POST", "/v1/hooks", { hookEvent: "Stop", threadId: "thr_a", payload: [] })).status).toBe(400);
    expect(hooks.received).toHaveLength(2);
  });

  test("raw shortcuts: /v1/hooks/:event and /v1/statusline", async () => {
    const h = { ...AUTH, [THREAD_ID_HEADER]: "thr_a", "x-ccx-tmux-pane": "%3", "x-ccx-claude-pid": "4242" };
    expect((await call("POST", "/v1/hooks/Notification", { message: "needs you" }, h)).status).toBe(204);
    expect((await call("POST", STATUSLINE_PATH, { model: { id: "opus" } }, h)).status).toBe(204);
    const extra = { threadId: "thr_a", tmuxPane: "%3", claudePid: 4242 };
    expect(hooks.received).toEqual([
      { hookEvent: "Notification", ...extra, payload: { message: "needs you" } },
      { hookEvent: "Statusline", ...extra, payload: { model: { id: "opus" } } },
    ]);
    expect((await call("POST", "/v1/hooks/Stop", {})).status).toBe(204); // no thread id: unmanaged
    expect((await call("POST", "/v1/hooks/Stop", "[1]", h)).status).toBe(400); // payload must be an object
    expect((await call("POST", "/v1/hooks/Bogus", {}, h)).status).toBe(404); // 0002 D14 allowlist
    const perm = await call("POST", "/v1/hooks/PermissionRequest", { tool_name: "Bash" }, h);
    expect(perm.status).toBe(200);
    expect(await perm.json()).toEqual({}); // no decision: the TUI keeps its prompt
  });
});

test("C3: setRemote replaces the remote listener; a failed bind leaves loopback only", async () => {
  const logs: string[] = [];
  const s2 = startServer({
    hostnames: ["127.0.0.1"],
    port: 0,
    token: TOKEN,
    bus: new InMemoryEventBus(),
    threads: new FakeThreadService(new InMemoryEventBus()),
    log: (m) => logs.push(m),
  });
  try {
    expect(s2.setRemote(undefined)).toBe(false);
    // 100.64.0.77 is on no interface here: the bind fails, the daemon keeps serving loopback.
    expect(s2.setRemote("100.64.0.77")).toBe(true);
    expect(s2.urls).toEqual([`http://127.0.0.1:${s2.port}`]);
    expect(logs.some((l) => l.includes("cannot listen on 100.64.0.77"))).toBe(true);
    // Never anything but loopback / Tailscale.
    expect(s2.setRemote("0.0.0.0")).toBe(true);
    expect(s2.urls).toEqual([`http://127.0.0.1:${s2.port}`]);
    expect((await fetch(`${s2.urls[0]}/v1/health`, { headers: AUTH })).status).toBe(200);
  } finally {
    await s2.stop();
  }
  expect(s2.setRemote("100.64.0.78")).toBe(false);
});

describe("lanes routes (ADR 0003)", () => {
  const lane = {
    id: LANE,
    projectId: "prj_w",
    threadId: "thr_a",
    repo: "/acme/api",
    branch: "feat/x",
    worktreePath: "/acme/.worktrees/x",
    head: "a".repeat(40),
  };
  const filters: unknown[] = [];
  const shells: string[] = [];
  const handler = createFetchHandler({
    token: TOKEN,
    threads: new FakeThreadService(new InMemoryEventBus()),
    lanes: {
      list: (filter) => {
        filters.push(filter);
        return [lane];
      },
      openShell: async (id) => {
        shells.push(id);
        if (id !== LANE) throw new CcxError("not_found", "no such lane");
        return { lane, created: true };
      },
    },
    health: { version: "x", startedAt: 0 },
  });
  const bare = createFetchHandler({
    token: TOKEN,
    threads: new FakeThreadService(new InMemoryEventBus()),
    health: { version: "x", startedAt: 0 },
  });
  const server = { upgrade: () => true, timeout: () => {} } as unknown as Parameters<typeof handler>[1];
  const hit = (h: typeof handler, method: string, path: string) =>
    h(new Request(`http://127.0.0.1:47800${path}`, { method, headers: AUTH }), server);

  test("GET /v1/lanes filters by thread / project; POST /v1/lanes/:id/shell opens the shell window", async () => {
    const res = await hit(handler, "GET", `${ROUTES.lanes.path}?threadId=thr_a&projectId=prj_w`);
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ lanes: [lane] });
    expect(filters).toEqual([{ threadId: "thr_a", projectId: "prj_w" }]);
    expect((await hit(handler, "GET", `${ROUTES.lanes.path}?threadId=a%20b`))?.status).toBe(400);

    const shell = await hit(handler, "POST", routePath("laneShell", { id: LANE }));
    expect(await shell?.json()).toEqual({ ok: true, laneId: LANE, tmuxWindow: LANE, created: true });
    expect((await hit(handler, "POST", routePath("laneShell", { id: "lane_ffffffffffffffff" })))?.status).toBe(404);
    expect((await hit(handler, "POST", routePath("laneShell", { id: "thr_a" })))?.status).toBe(400);
    expect(shells).toEqual([LANE, "lane_ffffffffffffffff"]);
  });

  test("without a lane tracker: an empty list, and 501 for shells and lane PTYs", async () => {
    expect(await (await hit(bare, "GET", ROUTES.lanes.path))?.json()).toEqual({ lanes: [] });
    expect((await hit(bare, "POST", routePath("laneShell", { id: LANE })))?.status).toBe(501);
    expect((await hit(bare, "GET", routePath("lanePty", { id: LANE })))?.status).toBe(501);
  });
});

describe("listener classes (ADR 0002 D1, D14, D18)", () => {
  const remote = createFetchHandler({
    token: TOKEN,
    listener: "remote",
    threads: new FakeThreadService(new InMemoryEventBus()),
    hooks: new FakeHookIngest(),
    pty: true,
    health: { version: "x", startedAt: 0 },
  });
  const server = { upgrade: () => true, timeout: () => {} } as unknown as Parameters<typeof remote>[1];
  const hit = (method: string, path: string, headers: Record<string, string> = AUTH, body?: string) =>
    remote(new Request(`http://100.64.0.5:47800${path}`, { method, headers, body }), server);

  test("hooks and statusline do not exist on the Tailscale listener (404, not 401)", async () => {
    for (const [method, path] of [
      ["POST", "/v1/hooks/Stop"],
      ["POST", "/v1/hooks"],
      ["POST", STATUSLINE_PATH],
    ] as const) {
      const res = await hit(
        method,
        path,
        { ...AUTH, "content-type": "application/json" },
        method === "POST" ? "{}" : undefined,
      );
      expect(res?.status).toBe(404);
    }
    expect((await hit("GET", ROUTES.state.path))?.status).toBe(200);
  });

  test("what Claude may do without asking is changed on the Mac itself only", async () => {
    let held = { skipPermissions: false, skipLastChecks: false };
    const make = (listener: "local" | "remote") =>
      createFetchHandler({
        token: TOKEN,
        listener,
        threads: new FakeThreadService(new InMemoryEventBus()),
        hooks: new FakeHookIngest(),
        health: { version: "x", startedAt: 0 },
        claudeSettings: {
          get: () => held,
          set: (next) => {
            held = next;
            return held;
          },
        },
      });
    const put = async (listener: "local" | "remote", body: object) => {
      const host = listener === "local" ? "127.0.0.1" : "100.64.0.5";
      const res = await make(listener)(
        new Request(`http://${host}:47800${ROUTES.setClaudeSettings.path}`, {
          method: "PUT",
          headers: { ...AUTH, host: `${host}:47800`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        server,
      );
      return res?.status;
    };
    const on = { skipPermissions: true, skipLastChecks: false };
    expect(await put("remote", on)).toBe(403);
    expect(held.skipPermissions).toBe(false);
    expect(await put("local", { skipPermissions: "yes" })).toBe(400);
    expect(await put("local", on)).toBe(200);
    expect(held).toEqual(on);
  });

  test("a long answer to another device is compressed when it can read that; short ones and loopback are not", async () => {
    const many = new FakeThreadService(new InMemoryEventBus());
    for (let i = 0; i < 40; i++) many.threads.set(`thr_${i}`, fakeThread(`thr_${i}`));
    const make = (listener: "local" | "remote") =>
      createFetchHandler({ token: TOKEN, listener, threads: many, health: { version: "x", startedAt: 0 } });
    const get = (listener: "local" | "remote", path: string, encoding?: string) =>
      make(listener)(
        new Request(`http://${listener === "local" ? "127.0.0.1" : "100.64.0.5"}:47800${path}`, {
          headers: { ...AUTH, ...(encoding ? { "accept-encoding": encoding } : {}) },
        }),
        server,
      );
    const plain = await (await get("remote", ROUTES.state.path))?.text();
    const res = (await get("remote", ROUTES.state.path, "gzip, deflate")) as Response;
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const packed = new Uint8Array(await res.arrayBuffer());
    expect(packed.length * 5).toBeLessThan((plain as string).length);
    expect(new TextDecoder().decode(Bun.gunzipSync(packed))).toBe(plain as string);
    for (const [listener, path] of [
      ["local", ROUTES.state.path],
      ["remote", ROUTES.health.path],
    ] as const) {
      const other = (await get(listener, path, "gzip")) as Response;
      expect(other.headers.get("content-encoding"), path).toBeNull();
      expect(await other.json()).toBeDefined();
    }
  });

  test("PTY over Tailscale (DECISIONS 2026-12-13): thread and lane PTYs upgrade on the remote listener, behind every guard", async () => {
    const upgrades: unknown[] = [];
    const ws = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "a" };
    const handler = createFetchHandler({
      token: TOKEN,
      listener: "remote",
      threads: new FakeThreadService(new InMemoryEventBus()),
      pty: true,
      lanes: { list: () => [], openShell: async () => Promise.reject(new Error("unused")) },
      peerCheck: async (ip) => (ip === "100.64.0.66" ? "forbidden" : "allow"),
      health: { version: "x", startedAt: 0 },
    });
    let peer = "100.64.0.5";
    const srv = {
      upgrade: (_req: Request, opts: { data: unknown }) => {
        upgrades.push(opts.data);
        return true;
      },
      requestIP: () => ({ address: peer }),
      timeout: () => {},
    } as unknown as Parameters<typeof handler>[1];
    const at = (path: string, headers: Record<string, string>, host = "100.64.0.5") =>
      handler(new Request(`http://${host}:47800${path}`, { headers }), srv);
    const threadPty = `${routePath("pty", { id: "thr_a" })}?cols=100&rows=30`;
    const lanePty = routePath("lanePty", { id: LANE });

    expect(await at(threadPty, { ...AUTH, ...ws })).toBeUndefined();
    expect(await at(lanePty, { ...AUTH, ...ws })).toBeUndefined();
    // A phone watches by default: it never resizes the Mac's terminal (`?role=primary` asks for size control).
    expect(upgrades).toEqual([
      { kind: "pty", threadId: "thr_a", size: { cols: 100, rows: 30 }, role: "viewer", remote: true },
      { kind: "pty", threadId: LANE, size: { cols: 80, rows: 24 }, role: "viewer", remote: true },
    ]);
    // Token required; the bearer subprotocol is a loopback-only carrier (0002 D10).
    expect((await at(threadPty, ws))?.status).toBe(401);
    expect((await at(threadPty, { ...ws, "sec-websocket-protocol": `ccx.v1, ccx.bearer.${TOKEN}` }))?.status).toBe(401);
    // C6 Host / Origin, C11 no secrets in URLs, C15 whois: same as every other route.
    expect((await at(threadPty, { ...AUTH, ...ws }, "evil.example"))?.status).toBe(421);
    expect((await at(threadPty, { ...AUTH, ...ws, origin: "https://evil.example" }))?.status).toBe(403);
    expect((await at(`${threadPty}&token=${TOKEN}`, { ...AUTH, ...ws }))?.status).toBe(400);
    peer = "100.64.0.66";
    expect((await at(threadPty, { ...AUTH, ...ws }))?.status).toBe(403);
    peer = "100.64.0.5";
    // Malformed lane ids never reach the bridge.
    expect((await at(routePath("lanePty", { id: "thr_a" }), { ...AUTH, ...ws }))?.status).toBe(400);
    expect(upgrades).toHaveLength(2);
  });

  test("C6: the Tailscale listener answers only Tailscale / MagicDNS hosts", async () => {
    const at = (host: string) =>
      remote(new Request(`http://${host}:47800${ROUTES.state.path}`, { headers: AUTH }), server);
    expect((await at("100.64.0.5"))?.status).toBe(200);
    expect((await at("mac.tail1234.ts.net"))?.status).toBe(200);
    expect((await at("mac"))?.status).toBe(200);
    expect((await at("evil.example"))?.status).toBe(421);
    expect((await at("127.0.0.1"))?.status).toBe(421);
  });

  test("C15: the remote listener checks the Tailscale peer before auth (403 / 503, fail closed)", async () => {
    const verdicts: Record<string, "allow" | "forbidden" | "unavailable"> = {
      "100.64.0.20": "allow",
      "100.64.0.21": "forbidden",
      "100.64.0.22": "unavailable",
    };
    const gated = createFetchHandler({
      token: TOKEN,
      listener: "remote",
      threads: new FakeThreadService(new InMemoryEventBus()),
      health: { version: "x", startedAt: 0 },
      peerCheck: async (ip) => verdicts[ip] ?? "forbidden",
    });
    const from = (address: string) =>
      ({ ...server, requestIP: () => ({ address, family: "IPv4", port: 1 }) }) as unknown as typeof server;
    const get = (address: string) =>
      gated(new Request(`http://100.64.0.5:47800${ROUTES.state.path}`, { headers: AUTH }), from(address));
    expect((await get("100.64.0.20"))?.status).toBe(200);
    const refused = (await get("100.64.0.21")) as Response;
    expect(refused.status).toBe(403);
    // Its own code, so a phone can tell "another Tailscale account" from a wrong pairing code.
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("peer_forbidden");
    expect((await get("100.64.0.22"))?.status).toBe(503);
  });

  test("C14: 11th failed authentication from one remote address → 429; loopback is never limited", async () => {
    const limited = createFetchHandler({
      token: TOKEN,
      listener: "remote",
      threads: new FakeThreadService(new InMemoryEventBus()),
      health: { version: "x", startedAt: 0 },
    });
    const from = (address: string) =>
      ({ ...server, requestIP: () => ({ address, family: "IPv4", port: 1 }) }) as unknown as typeof server;
    const get = (address: string, headers: Record<string, string>) =>
      limited(new Request(`http://100.64.0.5:47800${ROUTES.state.path}`, { headers }), from(address));
    for (let i = 0; i < 10; i++) expect((await get("100.64.0.9", { authorization: "Bearer nope" }))?.status).toBe(401);
    expect((await get("100.64.0.9", { authorization: "Bearer nope" }))?.status).toBe(429);
    expect((await get("100.64.0.9", AUTH))?.status).toBe(429);
    expect((await get("100.64.0.10", AUTH))?.status).toBe(200);
    for (let i = 0; i < 100; i++) {
      const res = await call("GET", "/v1/state", undefined, { authorization: "Bearer nope" });
      expect(res.status).toBe(401);
    }
  });

  test("the WS bearer subprotocol is a loopback-only fallback", async () => {
    const ws = { upgrade: "websocket", connection: "upgrade", "sec-websocket-protocol": `ccx.v1, ccx.bearer.${TOKEN}` };
    expect((await hit("GET", ROUTES.events.path, ws))?.status).toBe(401);
  });

  test("startup gate: 503 on everything but /v1/health until recovery finished", async () => {
    let ready = false;
    const gated = createFetchHandler({
      token: TOKEN,
      threads: new FakeThreadService(new InMemoryEventBus()),
      ready: () => ready,
      health: { version: "x", startedAt: 0 },
    });
    const get = (path: string) => gated(new Request(`http://127.0.0.1:1${path}`, { headers: AUTH }), server);
    expect((await get(ROUTES.health.path))?.status).toBe(200);
    const res = await get(ROUTES.state.path);
    expect(res?.status).toBe(503);
    expect(((await (res as Response).json()) as ErrorResponse).error.code).toBe("unavailable");
    expect((await gated(new Request(`http://127.0.0.1:1${ROUTES.state.path}`), server))?.status).toBe(401);
    ready = true;
    expect((await get(ROUTES.state.path))?.status).toBe(200);
  });

  test("transcript pages delegate to the tailer", async () => {
    const queries: unknown[] = [];
    const handler = createFetchHandler({
      token: TOKEN,
      threads,
      transcripts: {
        async page(q) {
          queries.push(q);
          return { threadId: q.threadId, sessionId: "s1", messages: [] };
        },
        async resolvePath() {
          return undefined;
        },
      },
      health: { version: "x", startedAt: 0 },
    });
    const res = await handler(
      new Request(`http://127.0.0.1:1${routePath("transcript", { id: "thr_a" })}?limit=5&cursor=abc`, {
        headers: AUTH,
      }),
      server,
    );
    expect(res?.status).toBe(200);
    expect(queries).toEqual([{ threadId: "thr_a", limit: 5, cursor: "abc" }]);
    const bad = await handler(
      new Request(`http://127.0.0.1:1${routePath("transcript", { id: "thr_a" })}?limit=x`, { headers: AUTH }),
      server,
    );
    expect(bad?.status).toBe(400);
  });
});

describe("optional collaborators", () => {
  test("POST /v1/threads/:id/takeover: 501 without a tracker, the tracker's answer with one", async () => {
    const path = routePath("takeoverThread", { id: "thr_a" });
    expect((await call("POST", path)).status).toBe(501);
    const s = startServer({
      hostnames: ["127.0.0.1"],
      port: 0,
      token: TOKEN,
      bus,
      threads,
      takeover: async (id, confirmed) => {
        if (id !== "thr_a") throw new CcxError("conflict", "not open elsewhere");
        return { killedPids: confirmed.map((p) => p.pid), thread: fakeThread("thr_a") };
      },
    });
    const body = JSON.stringify({ processes: [{ pid: 42, started: "Tue Dec 15 01:00:00 2026" }] });
    const post = (p: string, b?: string) =>
      fetch(`${s.urls[0]}${p}`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        ...(b ? { body: b } : {}),
      });
    try {
      const ok = await post(path, body);
      expect(await ok.json()).toEqual({ ok: true, killedPids: [42], thread: fakeThread("thr_a") });
      expect((await post(routePath("takeoverThread", { id: "thr_b" }), body)).status).toBe(409);
      // The confirmed processes are required.
      expect((await post(path)).status).toBe(400);
      expect((await post(path, JSON.stringify({ processes: [] }))).status).toBe(400);
    } finally {
      await s.stop();
    }
  });

  test("without HookIngest hooks are acknowledged; without a broker permissions are 501", async () => {
    const s = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads });
    try {
      const url = s.urls[0];
      const hook = await fetch(`${url}/v1/hooks`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ hookEvent: "Stop", threadId: "thr_a", payload: {} }),
      });
      expect(await hook.json()).toEqual({ ok: true });
      const perm = await fetch(`${url}/v1/permissions/prm_1`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ decision: "allow", threadId: "thr_a", inputDigest: "0".repeat(64) }),
      });
      expect(perm.status).toBe(501);
    } finally {
      await s.stop();
    }
  });
});

describe("binding", () => {
  const opts = {
    port: 0,
    token: TOKEN,
    get bus() {
      return bus;
    },
    get threads() {
      return threads;
    },
  };
  for (const host of ["0.0.0.0", "::", "::1", "192.168.1.10", "8.8.8.8", "localhost", "100.128.0.1", ""]) {
    test(`refuses ${JSON.stringify(host)}`, () => {
      expect(() => startServer({ ...opts, hostnames: [host] })).toThrow(/refusing to bind/);
    });
  }
  test("refuses a mixed list before binding anything", async () => {
    expect(() => startServer({ ...opts, hostnames: ["127.0.0.1", "0.0.0.0"] })).toThrow(/refusing to bind/);
  });
  test("refuses an empty list and an empty token", () => {
    expect(() => startServer({ ...opts, hostnames: [] })).toThrow(/no bind addresses/);
    expect(() => startServer({ ...opts, token: "", hostnames: ["127.0.0.1"] })).toThrow(/token/);
  });
  test("binds exactly 127.0.0.1", () => {
    expect(srv.urls).toEqual([`http://127.0.0.1:${srv.port}`]);
  });
});
