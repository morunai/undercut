import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { HOOK_HEADERS, type PermissionRequest } from "@ccx/protocol";
import type { Server } from "bun";
import { systemClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import { DaemonPermissionBroker } from "../permissions/broker";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import { tempDir } from "../testing";
import { DaemonThreadService } from "../threads";
import { DaemonHookIngest } from "./ingest";
import { createHookRoutes, type HookRoutes, type RequestTimeoutControl } from "./routes";

let store: SqliteStore;
let broker: DaemonPermissionBroker;
let ingest: DaemonHookIngest;
let routes: HookRoutes;
let server: Server<undefined>;
let base: string;
let timeouts: number[];

beforeEach(() => {
  const clock = systemClock;
  store = createStore({ path: ":memory:", clock });
  const bus = new InMemoryEventBus({ clock });
  const ids = createIdProvider();
  const threads = new DaemonThreadService({
    store,
    tmux: {} as never,
    worktrees: {} as never,
    bus,
    ids,
    clock,
    launch: { claudeBin: "claude", daemonUrl: "http://127.0.0.1:1", home: "/tmp" },
  });
  broker = new DaemonPermissionBroker({ store, bus, clock, threads });
  ingest = new DaemonHookIngest({
    store,
    bus,
    threads,
    clock,
    ids,
    exportsDir: join(tempDir("routes-"), "exports"),
    permissions: broker,
  });
  routes = createHookRoutes({ hooks: ingest, clock });
  store.insertProject(makeProject({ repoPath: "/repos/prj_a" }));
  store.insertThread(makeThread({ id: "thr_a" }));
  timeouts = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      const control: RequestTimeoutControl = {
        timeout(r, s) {
          timeouts.push(s);
          srv.timeout(r, s);
        },
      };
      if (path === "/v1/statusline") return routes.statusline(req);
      const m = path.match(/^\/v1\/hooks\/([^/]+)$/);
      if (m) return routes.hookEvent(req, m[1] as string, control);
      return new Response("no", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await ingest.whenIdle();
  broker.dispose();
  server.stop(true);
  store.close();
});

const BASH = { command: "touch x.txt" };

function post(
  event: string,
  body: unknown,
  headers: Record<string, string> = { [HOOK_HEADERS.threadId]: "thr_a" },
  signal?: AbortSignal,
) {
  return fetch(`${base}/v1/hooks/${event}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

const pendingPermission = () => waitFor(() => store.listPermissions({ status: ["pending"] })[0]);

test("non-blocking events answer 204 with no body", async () => {
  const res = await post("UserPromptSubmit", { session_id: "s1", prompt: "hi" });
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
  expect(store.getThread("thr_a")?.status).toBe("working");
  expect(timeouts).toEqual([]);
});

test("PermissionRequest long-polls and answers the D13 JSON the hook prints verbatim", async () => {
  const resP = post("PermissionRequest", { session_id: "s1", tool_name: "Bash", tool_input: BASH });
  const p: PermissionRequest = await pendingPermission();
  broker.decide(
    p.id,
    { decision: "deny", threadId: "thr_a", inputDigest: p.inputDigest, message: "not now" },
    "remote",
  );
  const res = await resP;
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "not now" } },
  });
  expect(timeouts).toEqual([0]); // idle timeout disabled for the long-poll
});

test("hook connection closed (terminal No/Esc) → the record is cancelled (D16)", async () => {
  const ac = new AbortController();
  const resP = post(
    "PermissionRequest",
    { session_id: "s1", tool_name: "Bash", tool_input: BASH },
    undefined,
    ac.signal,
  );
  const p = await pendingPermission();
  ac.abort();
  await resP.catch(() => undefined);
  const settled = await waitFor(() => {
    const cur = store.getPermission(p.id);
    return cur?.status === "pending" ? undefined : cur;
  });
  expect(settled).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
  expect(() => broker.decide(p.id, { decision: "allow", threadId: "thr_a", inputDigest: p.inputDigest })).toThrow();
});

test("no thread id → unmanaged path: PermissionRequest gets {} at once (Q6)", async () => {
  const res = await post("PermissionRequest", { session_id: "u1", tool_name: "Bash", tool_input: BASH }, {});
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({});
  expect(store.listPermissions()).toEqual([]);
});

test("allowlist, body cap, JSON object, header shapes", async () => {
  expect((await post("NotAHook", { session_id: "s1" })).status).toBe(404);
  expect((await post("Stop", "[1]")).status).toBe(400);
  expect((await post("Stop", "{nope")).status).toBe(400);
  expect((await post("Stop", { session_id: "s1" }, { [HOOK_HEADERS.threadId]: "a b" })).status).toBe(400);
  expect((await post("Stop", { session_id: "s1" }, { [HOOK_HEADERS.tmuxPane]: "x" })).status).toBe(400);
  expect((await post("Stop", { session_id: "s1" }, { [HOOK_HEADERS.claudePid]: "-1" })).status).toBe(400);
  const big = await post("Stop", { session_id: "s1", last_assistant_message: "x".repeat(3 * 1024 * 1024) });
  expect(big.status).toBe(413);
  const body = (await post("Stop", { session_id: "s1" }, { [HOOK_HEADERS.threadId]: "thr_missing" })).status;
  expect(body).toBe(404);
});

test("headers carry pane and pid (D8)", async () => {
  store.updateThread("thr_a", { tmuxPaneId: "%3" });
  const res = await post(
    "SessionStart",
    { session_id: "s9", source: "startup" },
    { [HOOK_HEADERS.tmuxPane]: "%3", [HOOK_HEADERS.claudePid]: "777" },
  );
  expect(res.status).toBe(204);
  expect(store.getThread("thr_a")?.activeSessionId).toBe("s9");
});

test("POST /v1/statusline", async () => {
  const res = await fetch(`${base}/v1/statusline`, {
    method: "POST",
    headers: { [HOOK_HEADERS.threadId]: "thr_a" },
    body: JSON.stringify({ session_id: "s1", model: { display_name: "Opus" } }),
  });
  expect(res.status).toBe(204);
  expect(store.getStatusline("thr_a")?.model).toBe("Opus");
});

test("wrapped POST /v1/hooks returns the HookIngestResponse", async () => {
  const req = new Request("http://x/v1/hooks", { method: "POST" });
  const res = await routes.wrapped({ hookEvent: "Stop", threadId: "thr_a", payload: { session_id: "s1" } }, req);
  expect(await res.json()).toEqual({ ok: true });
  const bad = await routes.wrapped({ hookEvent: "Stop", threadId: "thr_a", payload: {} }, req);
  expect(bad.status).toBe(400);
});
