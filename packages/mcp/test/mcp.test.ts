import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FakeDaemon, makeThread, must, TOKEN } from "./fake-daemon";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

const daemon = new FakeDaemon();
let home: string; // CCX_HOME with a valid token
let emptyHome: string; // CCX_HOME with no token
let wrongHome: string; // CCX_HOME with a token the daemon rejects
let deadUrl: string; // a URL nobody listens on

interface Session {
  client: Client;
  stderr: () => string;
  close: () => Promise<void>;
}

const open: Session[] = [];

async function connect(env: Record<string, string>, launch: { args?: string[]; cwd?: string } = {}): Promise<Session> {
  const transport = new StdioClientTransport({
    command: process.execPath, // bun
    args: launch.args ?? ["run", ENTRY],
    env, // merged by the SDK with a minimal safe default env (HOME, PATH, ...)
    stderr: "pipe",
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
  });
  let err = "";
  transport.stderr?.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const client = new Client({ name: "ccx-mcp-test", version: "0.0.0" });
  await client.connect(transport);
  const s: Session = { client, stderr: () => err, close: () => client.close() };
  open.push(s);
  return s;
}

function ccxEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { CCX_THREAD_ID: "t1", CCX_DAEMON_URL: daemon.url, CCX_HOME: home, ...extra };
}

interface ToolResult {
  text: string;
  isError: boolean;
}

async function call(s: Session, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const r = (await s.client.callTool({ name, arguments: args })) as {
    content: { type: string; text?: string }[];
    isError?: boolean;
  };
  const text = r.content.map((c) => c.text ?? "").join("\n");
  expect(text).not.toContain(TOKEN);
  return { text, isError: r.isError === true };
}

beforeAll(async () => {
  daemon.start();
  home = mkdtempSync(join(tmpdir(), "ccx-mcp-home-"));
  writeFileSync(join(home, "token"), `${TOKEN}\n`, { mode: 0o600 });
  emptyHome = mkdtempSync(join(tmpdir(), "ccx-mcp-empty-"));
  wrongHome = mkdtempSync(join(tmpdir(), "ccx-mcp-wrong-"));
  writeFileSync(join(wrongHome, "token"), "not-the-right-token", { mode: 0o600 });

  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  deadUrl = `http://127.0.0.1:${probe.port}`;
  probe.stop(true);
});

afterEach(async () => {
  for (const s of open.splice(0)) {
    expect(s.stderr()).not.toContain(TOKEN);
    await s.close();
  }
  daemon.reset();
});

afterAll(() => {
  daemon.stop();
  for (const d of [home, emptyHome, wrongHome]) rmSync(d, { recursive: true, force: true });
});

describe("tool listing", () => {
  test("exposes exactly the SPEC §4.5 tools (+ rename_branch) with JSON-schema inputs", async () => {
    const s = await connect(ccxEnv());
    const { tools } = await s.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "list_threads",
        "read_threads",
        "rename_branch",
        "rename_thread",
        "send_to_thread",
        "set_group",
        "set_icon",
        "set_status_note",
        "spawn_fork",
        "spawn_thread",
      ].sort(),
    );
    for (const t of tools) {
      expect(t.description?.length ?? 0).toBeGreaterThan(80);
      expect(t.inputSchema.type).toBe("object");
    }
    expect(byName.rename_thread?.inputSchema.required).toEqual(["title"]);
    expect(byName.spawn_fork?.inputSchema.required).toEqual(["name"]);
    expect(byName.spawn_thread?.inputSchema.required?.sort()).toEqual(["prompt", "title"]);
    expect(byName.list_threads?.inputSchema.required ?? []).toEqual([]);
    const note = must(
      (must(byName.set_status_note).inputSchema.properties as Record<string, { maxLength?: number }>).note,
    );
    expect(note.maxLength).toBe(80);
    expect(byName.list_threads?.annotations?.readOnlyHint).toBe(true);
  });

  test("advertises server instructions mentioning rename_thread", async () => {
    const s = await connect(ccxEnv());
    expect(s.client.getInstructions()).toContain("rename_thread");
    expect(s.client.getInstructions()).toContain("(ccx://thread/<id>)");
    expect(s.client.getInstructions()).toContain("a message costs the other thread a turn");
    // Claude Code cuts longer ones.
    expect(s.client.getInstructions()?.length).toBeLessThan(2048);
  });
});

describe("rename_branch", () => {
  test("POSTs rename-branch for the current thread; spaces are refused locally", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "rename_branch", { name: " fix/login-redirect " });
    expect(r.isError).toBe(false);
    expect(r.text).toBe('Renamed this thread\'s branch to "fix/login-redirect".');
    const req = must(daemon.requests[0]);
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/v1/threads/t1/rename-branch");
    expect(req.body).toEqual({ name: "fix/login-redirect" });
    expect((await call(s, "rename_branch", { name: "a b" })).isError).toBe(true);
    expect(daemon.requests).toHaveLength(1);
  });
});

describe("set_group", () => {
  test("an existing group of the thread's project (ignoring case): one PATCH, no new group", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "set_group", { name: " auth " });
    expect(r.isError).toBe(false);
    expect(r.text).toBe('Moved this thread to group "Auth".');
    expect(daemon.requests.map((q) => `${q.method} ${q.path}`)).toEqual(["GET /v1/state", "PATCH /v1/threads/t1"]);
    expect(daemon.requests[1]?.body).toEqual({ groupId: "g1" });
  });

  test("a name only another project has: created in this project, then the thread moves", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "set_group", { name: "Cart" });
    expect(r.text).toBe('Created group "Cart" and moved this thread into it.');
    expect(daemon.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      "GET /v1/state",
      "POST /v1/projects/p1/groups",
      "PATCH /v1/threads/t1",
    ]);
    expect(daemon.requests[1]?.body).toEqual({ name: "Cart" });
    expect(daemon.state.threads.find((t) => t.id === "t1")?.groupId).toBe(must(daemon.state.groups.at(-1)).id);
  });

  test('"" takes the thread out of its group', async () => {
    const s = await connect(ccxEnv());
    expect((await call(s, "set_group", { name: "" })).text).toBe("This thread is not in a group now.");
    expect(daemon.requests.map((q) => q.body)).toEqual([{ groupId: null }]);
  });
});

describe("rename_thread", () => {
  test("PATCHes the current thread with the bearer token", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "rename_thread", { title: "Fix cart rounding" });
    expect(r.isError).toBe(false);
    expect(r.text).toBe('Renamed this thread to "Fix cart rounding" (id t1).');
    expect(daemon.requests).toHaveLength(1);
    const req = must(daemon.requests[0]);
    expect(req.method).toBe("PATCH");
    expect(req.path).toBe("/v1/threads/t1");
    expect(req.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.contentType).toBe("application/json");
    expect(req.body).toEqual({ title: "Fix cart rounding" });
  });

  test("collapses newlines/whitespace into a single line", async () => {
    const s = await connect(ccxEnv());
    await call(s, "rename_thread", { title: "  Auth:\n  add   OAuth \n" });
    expect(daemon.requests[0]?.body).toEqual({ title: "Auth: add OAuth" });
  });

  test("rejects titles over 80 chars without calling the daemon", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "rename_thread", { title: "x".repeat(81) });
    expect(r.isError).toBe(true);
    expect(daemon.requests).toHaveLength(0);
  });

  test("whitespace-only title is a tool error", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "rename_thread", { title: "   " });
    expect(r.isError).toBe(true);
    expect(daemon.requests).toHaveLength(0);
  });

  test("unknown thread id → clear 'not found' error", async () => {
    const s = await connect(ccxEnv({ CCX_THREAD_ID: "ghost" }));
    const r = await call(s, "rename_thread", { title: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("could not find thread ghost");
  });
});

describe("set_status_note", () => {
  test("PATCHes statusNote", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "set_status_note", { note: "running e2e tests" });
    expect(r).toEqual({ isError: false, text: 'Status note set: "running e2e tests".' });
    const req = must(daemon.requests[0]);
    expect([req.method, req.path]).toEqual(["PATCH", "/v1/threads/t1"]);
    expect(req.body).toEqual({ statusNote: "running e2e tests" });
  });

  test("empty note clears it (statusNote: null)", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "set_status_note", { note: "" });
    expect(r).toEqual({ isError: false, text: "Status note cleared." });
    expect(daemon.requests[0]?.body).toEqual({ statusNote: null });
  });

  test("accepts exactly 80 chars, rejects 81 without a request", async () => {
    const s = await connect(ccxEnv());
    expect((await call(s, "set_status_note", { note: "n".repeat(80) })).isError).toBe(false);
    const r = await call(s, "set_status_note", { note: "n".repeat(81) });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/80/);
    expect(daemon.requests).toHaveLength(1);
  });
});

describe("set_icon", () => {
  test("PATCHes the kind; a name that is no kind is refused without a request", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "set_icon", { icon: "auth" });
    expect(r).toEqual({ isError: false, text: 'This thread\'s icon is "auth" now.' });
    const req = must(daemon.requests[0]);
    expect([req.method, req.path, req.body]).toEqual(["PATCH", "/v1/threads/t1", { icon: "auth" }]);
    expect((await call(s, "set_icon", { icon: "key.fill" })).isError).toBe(true);
    expect(daemon.requests).toHaveLength(1);
  });

  test("the user's choice stays, and Claude is told so", async () => {
    must(daemon.state.threads.find((t) => t.id === "t1")).icon = { kind: "game", setBy: "user" };
    const s = await connect(ccxEnv());
    const r = await call(s, "set_icon", { icon: "auth" });
    expect(r).toEqual({
      isError: false,
      text: "The user chose this thread's icon (game); it stays. No changes were made.",
    });
  });

  test("an older daemon refuses the field: a readable error", async () => {
    daemon.override = () =>
      Response.json({ error: { code: "bad_request", message: "UpdateThreadRequest: unknown icon" } }, { status: 400 });
    const s = await connect(ccxEnv());
    const r = await call(s, "set_icon", { icon: "auth" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("unknown icon");
  });
});

describe("spawn_fork", () => {
  test("POSTs /fork with title and prompt", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_fork", { name: "try Redis", prompt: "Swap the cache for Redis." });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('new thread "try Redis" (id t100)');
    expect(r.text).toContain("tmux window t100");
    expect(r.text).toContain("nested under t1");
    const req = must(daemon.requests[0]);
    expect([req.method, req.path]).toEqual(["POST", "/v1/threads/t1/fork"]);
    expect(req.body).toEqual({ title: "try Redis", prompt: "Swap the cache for Redis.", reportBack: true });
    expect(daemon.state.threads.find((t) => t.id === "t100")?.parentThreadId).toBe("t1");
  });

  test("prompt is optional and omitted from the body when not given", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_fork", { name: "alt approach" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("idle until the user prompts it");
    expect(daemon.requests[0]?.body).toEqual({ title: "alt approach" });
  });
});

describe("spawn_thread", () => {
  test("resolves project by case-insensitive name and POSTs /v1/threads", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_thread", { project: "billing", title: "Invoice CSV", prompt: "Add CSV export." });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("in project Billing (id p2)");
    expect(daemon.requests.map((q) => `${q.method} ${q.path}`)).toEqual(["GET /v1/state", "POST /v1/threads"]);
    expect(daemon.requests[1]?.body).toEqual({
      projectId: "p2",
      title: "Invoice CSV",
      kind: "task",
      prompt: "Add CSV export.",
      worktree: true,
      reportBack: true,
    });
    expect(r.text).toContain("do not wait or poll");
    expect(r.text).toContain("It works in its own git worktree at /tmp/wt/");
  });

  test("a workspace project gets no worktree: its threads run at the workspace root", async () => {
    must(daemon.state.projects.find((p) => p.id === "p2")).kind = "workspace";
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_thread", { project: "p2", title: "Invoice CSV", prompt: "go" });
    expect(r.isError).toBe(false);
    expect(daemon.requests[1]?.body).not.toHaveProperty("worktree");
    expect(r.text).toContain("It runs at the workspace root.");
    expect(r.text).not.toContain("worktree at");
  });

  test("an explicit repo kind gets a worktree too", async () => {
    must(daemon.state.projects.find((p) => p.id === "p1")).kind = "repo";
    const s = await connect(ccxEnv());
    await call(s, "spawn_thread", { title: "Docs pass", prompt: "Update README." });
    expect((must(daemon.requests[1]).body as { worktree?: boolean }).worktree).toBe(true);
  });

  test("resolves project by id and by repo directory name", async () => {
    const s = await connect(ccxEnv());
    await call(s, "spawn_thread", { project: "p1", title: "a", prompt: "do a" });
    await call(s, "spawn_thread", { project: "billing-svc", title: "b", prompt: "do b" });
    const posts = daemon.requests.filter((q) => q.method === "POST");
    expect(posts.map((q) => (q.body as { projectId: string }).projectId)).toEqual(["p1", "p2"]);
  });

  test("defaults to the current thread's project", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_thread", { title: "Docs pass", prompt: "Update README." });
    expect(r.isError).toBe(false);
    expect((must(daemon.requests[1]).body as { projectId: string }).projectId).toBe("p1");
  });

  test("unknown project → error listing known projects, nothing created", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_thread", { project: "nope", title: "x", prompt: "y" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No ccx project matches "nope"');
    expect(r.text).toContain("my-app (id p1)");
    expect(daemon.requests.some((q) => q.method === "POST")).toBe(false);
  });

  test("works outside ccx when project is explicit; needs it otherwise", async () => {
    const s = await connect({ CCX_DAEMON_URL: daemon.url, CCX_HOME: home });
    const ok = await call(s, "spawn_thread", { project: "my-app", title: "x", prompt: "y" });
    expect(ok.isError).toBe(false);
    expect(daemon.requests[1]?.body).not.toHaveProperty("spawnedByThreadId");
    // Nobody to report to.
    expect(daemon.requests[1]?.body).not.toHaveProperty("reportBack");
    const bad = await call(s, "spawn_thread", { title: "x", prompt: "y" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("CCX_THREAD_ID is not set");
  });
});

describe("send_to_thread", () => {
  test("posts to the thread with that id, for this thread, and says how it was read", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "send_to_thread", { thread: " t4 ", message: "Add the totals too." });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("invoice export");
    expect(r.text).toContain("do not wait or poll");
    expect(r.text).toContain("together with those of the other threads");
    const post = must(daemon.requests.at(-1));
    expect(`${post.method} ${post.path}`).toBe("POST /v1/threads/t4/prompt");
    expect(post.threadHeader).toBe("t1");
    expect(post.body).toEqual({ text: "Add the totals too.", reportBack: true });
    const quiet = await call(s, "send_to_thread", { thread: "t4", message: "FYI", report_back: false });
    expect(quiet.text).not.toContain("arrives here");
    expect(must(daemon.requests.at(-1)).body).toEqual({ text: "FYI" });
  });

  test("a title, a blank message, a long one and a session outside ccx send nothing", async () => {
    const s = await connect(ccxEnv());
    expect((await call(s, "send_to_thread", { thread: "invoice export", message: "x" })).text).toContain(
      "No ccx thread",
    );
    expect((await call(s, "send_to_thread", { thread: "t4", message: "  " })).isError).toBe(true);
    expect((await call(s, "send_to_thread", { thread: "t4", message: "ư".repeat(5000) })).text).toContain(
      "Nothing was sent",
    );
    const outside = await connect({ CCX_DAEMON_URL: daemon.url, CCX_HOME: home });
    expect((await call(outside, "send_to_thread", { thread: "t4", message: "x" })).isError).toBe(true);
    expect(daemon.requests.some((q) => q.method === "POST")).toBe(false);
  });
});

describe("list_threads", () => {
  test("renders a compact project → thread → fork tree", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "list_threads", {});
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      [
        "my-app (id p1) — /src/my-app",
        "  - feat-auth [working] (id t1) ← you",
        "    ↳ try Redis [needs input] (id t2) · note: waiting on CI",
        "  - fix-cart [done] (id t3)",
        "Billing (id p2) — /src/billing-svc",
        "  - invoice export [failed] (id t4)",
      ].join("\n"),
    );
    expect(daemon.requests.map((q) => `${q.method} ${q.path}`)).toEqual(["GET /v1/state"]);
  });

  test("filters by project name", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "list_threads", { project: "Billing" });
    expect(r.text).toBe(["Billing (id p2) — /src/billing-svc", "  - invoice export [failed] (id t4)"].join("\n"));
  });
});

describe("environment and failure modes", () => {
  test("missing CCX_THREAD_ID → thread-scoped tools explain they only work in ccx sessions", async () => {
    const s = await connect({ CCX_DAEMON_URL: daemon.url, CCX_HOME: home });
    for (const [name, args] of [
      ["rename_thread", { title: "x" }],
      ["set_status_note", { note: "x" }],
      ["set_icon", { icon: "auth" }],
      ["spawn_fork", { name: "x" }],
    ] as const) {
      const r = await call(s, name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("only works inside a Claude Code session launched by ccx");
      expect(r.text).toContain("CCX_THREAD_ID");
    }
    expect(daemon.requests).toHaveLength(0);
    // read-only listing still works without a thread
    const l = await call(s, "list_threads", {});
    expect(l.isError).toBe(false);
    expect(l.text).not.toContain("← you");
  });

  test("missing CCX_DAEMON_URL → clear error", async () => {
    const s = await connect({ CCX_THREAD_ID: "t1", CCX_HOME: home });
    const r = await call(s, "list_threads", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("CCX_DAEMON_URL is not set");
  });

  test("daemon down → fast, clear error", async () => {
    const s = await connect(ccxEnv({ CCX_DAEMON_URL: deadUrl }));
    const t0 = performance.now();
    const r = await call(s, "rename_thread", { title: "x" });
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`not reachable at ${deadUrl}`);
  });

  test("daemon hangs → request times out instead of hanging", async () => {
    daemon.override = () => new Promise<Response>((res) => setTimeout(() => res(Response.json({})), 3000));
    const s = await connect(ccxEnv({ CCX_MCP_TIMEOUT_MS: "300" }));
    const t0 = performance.now();
    const r = await call(s, "spawn_fork", { name: "slow" });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("did not respond within 300 ms");
    // POSTs are not idempotent: Claude must check before retrying.
    expect(r.text).toContain("list_threads");
  });

  test("token file missing → clear error, no request sent", async () => {
    const s = await connect(ccxEnv({ CCX_HOME: emptyHome }));
    const r = await call(s, "rename_thread", { title: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(join(emptyHome, "token"));
    expect(r.text).toContain("does not exist");
    expect(daemon.requests).toHaveLength(0);
  });

  test("token rejected → unauthorized error that never echoes a token", async () => {
    const s = await connect(ccxEnv({ CCX_HOME: wrongHome }));
    const r = await call(s, "list_threads", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("rejected the token");
    expect(r.text).not.toContain("not-the-right-token");
  });

  test("daemon 5xx → error carries the daemon's message", async () => {
    daemon.override = () =>
      Response.json({ error: { code: "tmux", message: "tmux server unavailable" } }, { status: 503 });
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_fork", { name: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("HTTP 503");
    expect(r.text).toContain("tmux server unavailable");
  });

  test("accepts {thread: Thread} envelopes from the daemon", async () => {
    daemon.override = (req) =>
      req.method === "PATCH"
        ? Response.json({ thread: { ...must(daemon.state.threads[0]), title: "Wrapped" } })
        : undefined;
    const s = await connect(ccxEnv());
    const r = await call(s, "rename_thread", { title: "Wrapped" });
    expect(r).toEqual({ isError: false, text: 'Renamed this thread to "Wrapped" (id t1).' });
  });

  test("2xx without a Thread body still counts as success (no duplicate spawns on retry)", async () => {
    daemon.override = (req) =>
      req.method === "POST" || req.method === "PATCH" ? Response.json({ ok: true }, { status: 200 }) : undefined;
    const s = await connect(ccxEnv());
    const fork = await call(s, "spawn_fork", { name: "try Redis" });
    expect(fork.isError).toBe(false);
    expect(fork.text).toContain("did not return its id");
    const spawn = await call(s, "spawn_thread", { project: "p2", title: "Invoice CSV", prompt: "go" });
    expect(spawn.isError).toBe(false);
    expect(spawn.text).toContain('"Invoice CSV"');
    const rename = await call(s, "rename_thread", { title: "New name" });
    expect(rename).toEqual({ isError: false, text: 'Renamed this thread to "New name" (id t1).' });
  });

  test("accepts {project, thread} create responses", async () => {
    daemon.override = (req) =>
      req.method === "POST" && req.path === "/v1/threads"
        ? Response.json(
            {
              project: daemon.state.projects[1],
              thread: { ...must(daemon.state.threads[3]), id: "t77", title: "Invoice CSV" },
            },
            { status: 201 },
          )
        : undefined;
    const s = await connect(ccxEnv());
    const r = await call(s, "spawn_thread", { project: "Billing", title: "Invoice CSV", prompt: "go" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("(id t77)");
  });

  test("405/501 → route-not-supported error", async () => {
    daemon.override = (req) =>
      req.method === "PATCH"
        ? Response.json({ error: { code: "not_implemented", message: "nope" } }, { status: 501 })
        : undefined;
    const s = await connect(ccxEnv());
    const r = await call(s, "set_status_note", { note: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not support PATCH /v1/threads/t1");
  });

  test("invalid CCX_DAEMON_URL is reported without echoing its value", async () => {
    const s = await connect(ccxEnv({ CCX_DAEMON_URL: "not a url user:hunter2" }));
    const r = await call(s, "list_threads", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not a valid URL");
    expect(r.text).not.toContain("hunter2");
  });
});

describe("launch isolation (README command)", () => {
  test("a project's bunfig.toml preload and .env in claude's cwd cannot corrupt stdio or config", async () => {
    // claude spawns MCP servers with cwd = the thread's worktree. Plain `bun run <entry>` would load that
    // project's bunfig.toml (preload scripts writing to stdout break JSON-RPC) and .env (could set CCX_HOME).
    const hostile = mkdtempSync(join(tmpdir(), "ccx-mcp-cwd-"));
    try {
      writeFileSync(join(hostile, "pre.ts"), 'console.log("NOT-JSON-RPC");\n');
      writeFileSync(join(hostile, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
      writeFileSync(join(hostile, ".env"), `CCX_HOME=${emptyHome}\n`);
      // No CCX_HOME in the real env, so a loaded .env WOULD take effect; the token lives at $HOME/.ccx/token.
      const fakeHome = join(hostile, "home");
      mkdirSync(join(fakeHome, ".ccx"), { recursive: true });
      writeFileSync(join(fakeHome, ".ccx", "token"), TOKEN, { mode: 0o600 });
      const pkgDir = join(import.meta.dir, "..");
      const s = await connect(
        { CCX_THREAD_ID: "t1", CCX_DAEMON_URL: daemon.url, HOME: fakeHome },
        {
          cwd: hostile,
          args: [`--cwd=${pkgDir}`, "--no-env-file", "run", ENTRY],
        },
      );
      const r = await call(s, "list_threads", {});
      expect(r.isError).toBe(false);
      expect(r.text).toContain("feat-auth");
    } finally {
      rmSync(hostile, { recursive: true, force: true });
    }
  });
});

describe("protocol alignment and limits", () => {
  test("every request names the calling thread in X-Ccx-Thread-Id (spawnedBy, ADR 0002 D17)", async () => {
    const s = await connect(ccxEnv());
    await call(s, "list_threads", {});
    await call(s, "rename_thread", { title: "Fix cart" });
    expect(daemon.requests.map((q) => q.threadHeader)).toEqual(["t1", "t1"]);
    const out = await connect({ CCX_DAEMON_URL: daemon.url, CCX_HOME: home });
    daemon.requests.length = 0;
    await call(out, "list_threads", {});
    expect(daemon.requests[0]?.threadHeader).toBeNull();
  });

  test("the token is only ever sent to a loopback http daemon URL", async () => {
    const port = new URL(daemon.url).port;
    for (const url of [`https://127.0.0.1:${port}`, `http://example.com:${port}`, `http://u:p@127.0.0.1:${port}`]) {
      const s = await connect(ccxEnv({ CCX_DAEMON_URL: url }));
      const r = await call(s, "list_threads", {});
      expect(r.isError).toBe(true);
      expect(r.text).toContain("loopback");
    }
    expect(daemon.requests).toHaveLength(0);
    const ok = await connect(ccxEnv({ CCX_DAEMON_URL: `http://localhost:${port}` }));
    expect((await call(ok, "list_threads", {})).isError).toBe(false);
  });

  test("prompts over 8 KiB (UTF-8) are refused before any request", async () => {
    const s = await connect(ccxEnv());
    const big = "é".repeat(4097); // 8194 bytes, 4097 chars
    const r1 = await call(s, "spawn_thread", { title: "x", prompt: big });
    expect(r1.isError).toBe(true);
    expect(r1.text).toContain("8192 bytes");
    const r2 = await call(s, "spawn_fork", { name: "x", prompt: big });
    expect(r2.isError).toBe(true);
    expect(daemon.requests).toHaveLength(0);
    expect((await call(s, "spawn_fork", { name: "x", prompt: "é".repeat(4096) })).isError).toBe(false);
  });

  test("list_threads labels the exited and dormant statuses", async () => {
    daemon.state.threads.push(
      makeThread({ id: "t5", projectId: "p2", title: "gone", status: "exited" }),
      makeThread({ id: "t6", projectId: "p2", title: "sleepy", status: "dormant" }),
    );
    const s = await connect(ccxEnv());
    const r = await call(s, "list_threads", { project: "p2" });
    expect(r.text).toContain("gone [exited] (id t5)");
    expect(r.text).toContain("sleepy [dormant] (id t6)");
  });
});

describe("read_threads", () => {
  const at = (minutes: number) => Date.now() - minutes * 60_000 - 1000;
  const line = (minutes: number) => ({ uuid: `u${minutes}`, sessionId: "s", ts: at(minutes) });

  test("shows the end of several threads: last prompt, last answer, what ran since, what it waits for", async () => {
    must(daemon.state.threads.find((t) => t.id === "t2")).pendingInput = {
      kind: "terminal",
      since: at(5),
      text: "Run the migration?",
    };
    daemon.transcripts.t2 = [
      [
        { kind: "user", ...line(30), text: "Swap the cache" },
        { kind: "assistant_text", ...line(20), text: "Redis works,\nmigrating now." },
        { kind: "tool_use", ...line(19), toolUseId: "a", name: "Edit", input: { file_path: "/src/cache.ts" } },
        { kind: "tool_result", ...line(18), toolUseId: "a", content: "SECRET RESULT", isError: false },
        { kind: "tool_use", ...line(5), toolUseId: "b", name: "Bash", input: { command: "bun migrate" } },
      ],
    ];
    const s = await connect(ccxEnv());
    const r = await call(s, "read_threads", { threads: ["redis", "t3", "nope"] });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("## try Redis [needs input] (id t2)");
    expect(r.text).toContain("project my-app · branch ccx/t2 · last activity 5 min ago");
    expect(r.text).toContain("waiting for the user: Run the migration?");
    expect(r.text).toContain("User (30 min ago): Swap the cache");
    expect(r.text).toContain("Claude (20 min ago): Redis works,\n    migrating now.");
    expect(r.text).toContain("Since then: 2 tool calls, the last one Bash (bun migrate)");
    expect(r.text).not.toContain("SECRET RESULT");
    expect(r.text).toContain("## fix-cart [done] (id t3)");
    expect(r.text).toContain("no Claude conversation");
    expect(r.text).toContain('No ccx thread matches "nope"');
    expect(daemon.requests.every((q) => q.method === "GET")).toBe(true);
  });

  test("reads back past pages of tool calls and keeps the prompt; long and hostile text is cut and cleaned", async () => {
    const tool = { kind: "tool_use" as const, ...line(1), toolUseId: "x", name: "Read", input: {} };
    daemon.transcripts.t1 = [
      [tool, tool],
      [
        { kind: "assistant_text", ...line(8), text: "one" },
        { kind: "assistant_text", ...line(7), text: `START${"x".repeat(9000)}\u001b[31mEND` },
      ],
      [{ kind: "user", ...line(200), text: "Do the auth work" }],
    ];
    const s = await connect(ccxEnv());
    const r = await call(s, "read_threads", { threads: ["t1"], messages: 1 });
    expect(r.text).toContain("User (3 h ago): Do the auth work");
    expect(r.text).toContain("START");
    expect(r.text).toContain("[31mEND");
    expect(r.text).not.toContain("\u001b");
    expect(r.text).not.toContain(": one");
    expect(r.text.length).toBeLessThan(2600);
    expect(r.text).toContain("Since then: 2 tool calls, the last one Read");
  });

  test("an ambiguous title names the candidates; nothing readable is an error", async () => {
    const s = await connect(ccxEnv());
    const r = await call(s, "read_threads", { threads: ["f"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("matches 2 threads");
    expect(r.text).toContain("(id t3)");
  });

  test("a thread of another agent: the daemon's reason reaches the caller as it is", async () => {
    const message = "This is a conversation with Codex. Ask the user to hand this over if you need it.";
    daemon.override = (req) =>
      req.path.endsWith("/transcript")
        ? Response.json({ error: { code: "forbidden", message } }, { status: 403 })
        : undefined;
    const s = await connect(ccxEnv());
    const r = await call(s, "read_threads", { threads: ["t2"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(message);
    expect(r.text).not.toContain("token");
  });
});
