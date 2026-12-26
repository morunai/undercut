/**
 * Test support: an in-memory stand-in for the daemon's HTTP/WS API on 127.0.0.1:<ephemeral>, used by
 * the CLI tests. Implements just enough of SPEC §4.7 (+ the proposed POST /v1/projects) to exercise
 * every command, and records each request.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  AGENT_HEADER,
  type Event,
  type Lane,
  type Project,
  type StateSnapshot,
  type Thread,
  type ThreadStatus,
} from "@ccx/protocol";
import type { Server, ServerWebSocket } from "bun";

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
  /** AGENT_HEADER, when it was there. */
  agent?: string;
}

export interface FakeDaemon {
  url: string;
  token: string;
  /** Env for runCli: CCX_HOME (with a 0600 token file) + CCX_DAEMON_URL. */
  env: Record<string, string>;
  state: StateSnapshot;
  /** ADR 0003 lanes served by GET /v1/lanes (filter by threadId / projectId) and POST /v1/lanes/:id/shell. */
  lanes: Lane[];
  requests: RecordedRequest[];
  /** Thread ids whose branch counts as unmerged (DELETE without force → 409 branch_unmerged). */
  unmerged: Set<string>;
  /** Broadcast a bus-style event to connected WS clients (seq assigned here). */
  emit(type: Event["type"], payload: unknown, threadId?: string): Event;
  /** Drop every WS connection (simulates a daemon restart / network blip). */
  dropSockets(): void;
  /** Number of WS upgrades accepted so far, with the `since` each one asked for. */
  wsConnects: Array<{ since: string | null }>;
  stop(): void;
}

let n = 0;
const ulid = () => (++n).toString(36).padStart(26, "0");

export function makeProject(over: Partial<Project> = {}): Project {
  return { id: `prj_${ulid()}`, name: "web", repoPath: "/srv/web", createdAt: 1000 + n, pinned: false, ...over };
}

export function makeThread(projectId: string, over: Partial<Thread> = {}): Thread {
  const id = over.id ?? `thr_${ulid()}`;
  return {
    id,
    projectId,
    title: "task",
    kind: "task",
    worktreePath: `/wt/${id}`,
    branch: `ccx/${id}`,
    tmuxWindow: id,
    status: "idle",
    sessionIds: [],
    pinned: false,
    createdAt: 2000 + n,
    updatedAt: 2000 + n,
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function apiError(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export function startFakeDaemon(home: string): FakeDaemon {
  const token = "t".repeat(43);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "token"), `${token}\n`, { mode: 0o600 });

  const state: StateSnapshot = {
    seq: 0,
    projects: [],
    threads: [],
    sessions: [],
    agents: [],
    statuslines: [],
    permissions: [],
    groups: [],
  };
  const requests: RecordedRequest[] = [];
  const lanes: Lane[] = [];
  const unmerged = new Set<string>();
  const sockets = new Set<ServerWebSocket<unknown>>();
  const wsConnects: Array<{ since: string | null }> = [];

  const emit = (type: Event["type"], payload: unknown, threadId?: string): Event => {
    state.seq++;
    const event = { type, payload, seq: state.seq, ts: Date.now(), ...(threadId ? { threadId } : {}) } as Event;
    for (const ws of sockets) ws.send(JSON.stringify(event));
    return event;
  };

  const handle = async (req: Request, server: Server<unknown>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== `Bearer ${token}`) {
      return apiError(401, "unauthorized", "missing or invalid bearer token");
    }
    if (url.pathname === "/v1/events") {
      wsConnects.push({ since: url.searchParams.get("since") });
      return server.upgrade(req, { data: undefined }) ? undefined : apiError(400, "bad_request", "expected websocket");
    }
    const text = req.method === "GET" || req.method === "DELETE" ? "" : await req.text();
    const body = text ? JSON.parse(text) : undefined;
    const agent = req.headers.get(AGENT_HEADER);
    requests.push({ method: req.method, path: url.pathname, query: url.search, body, ...(agent ? { agent } : {}) });

    const route = `${req.method} ${url.pathname}`;
    if (route === "GET /v1/health") return json({ ok: true, version: "0.0.0", pid: process.pid, startedAt: 1 });
    if (route === "GET /v1/state") return json(state);
    if (route === "GET /v1/lanes") {
      const threadId = url.searchParams.get("threadId");
      const projectId = url.searchParams.get("projectId");
      return json({
        lanes: lanes.filter(
          (l) => (threadId === null || l.threadId === threadId) && (projectId === null || l.projectId === projectId),
        ),
      });
    }
    const shell = /^\/v1\/lanes\/([^/]+)\/shell$/.exec(url.pathname);
    if (shell && req.method === "POST") {
      const laneId = decodeURIComponent(shell[1] as string);
      if (!lanes.some((l) => l.id === laneId)) return apiError(404, "not_found", "unknown lane");
      return json({ ok: true, laneId, tmuxWindow: laneId, created: true });
    }
    if (route === "POST /v1/projects") {
      const project = makeProject({ repoPath: body.repoPath, name: body.name ?? basename(body.repoPath) });
      state.projects.push(project);
      return json({ project }, 201);
    }
    const pg = /^\/v1\/projects\/([^/]+)\/groups$/.exec(url.pathname);
    if (pg && req.method === "POST") {
      const projectId = decodeURIComponent(pg[1] as string);
      const groups = state.groups ?? [];
      const group = {
        id: `grp_${ulid()}`,
        projectId,
        name: body.name,
        color: body.color ?? "violet",
        order: groups.filter((g) => g.projectId === projectId).length,
        collapsed: false,
        createdAt: 3000,
      };
      groups.push(group);
      return json({ group }, 201);
    }
    const gm = /^\/v1\/groups\/([^/]+)$/.exec(url.pathname);
    if (gm) {
      const group = state.groups?.find((g) => g.id === decodeURIComponent(gm[1] as string));
      if (!group) return apiError(404, "not_found", "unknown group");
      if (req.method === "PATCH") {
        Object.assign(group, body);
        return json({ group });
      }
      if (req.method === "DELETE") {
        state.groups = (state.groups ?? []).filter((g) => g !== group);
        const threadIds = state.threads.filter((t) => t.groupId === group.id).map((t) => t.id);
        for (const t of state.threads) if (t.groupId === group.id) delete t.groupId;
        return json({ groupId: group.id, projectId: group.projectId, threadIds });
      }
    }
    const pm = /^\/v1\/projects\/([^/]+)$/.exec(url.pathname);
    if (pm) {
      const project = state.projects.find((p) => p.id === decodeURIComponent(pm[1] as string));
      if (!project) return apiError(404, "not_found", "unknown project");
      if (req.method === "PATCH") {
        if (body.name !== undefined) project.name = body.name;
        return json({ project });
      }
      if (req.method === "DELETE") {
        const mine = state.threads.filter((t) => t.projectId === project.id);
        if (mine.length > 0 && url.searchParams.get("force") !== "true") {
          return apiError(409, "conflict", "project still has threads");
        }
        state.threads = state.threads.filter((t) => t.projectId !== project.id);
        state.projects = state.projects.filter((p) => p.id !== project.id);
        return json({
          projectId: project.id,
          threads: mine.map((t) => ({
            threadId: t.id,
            windowKilled: true,
            worktreeRemoved: false,
            branchDeleted: false,
          })),
        });
      }
    }
    if (route === "POST /v1/threads") {
      let project = state.projects.find((p) => p.id === body.projectId);
      if (!project && body.repoPath) {
        project = makeProject({ repoPath: body.repoPath, name: basename(body.repoPath) });
        state.projects.push(project);
      }
      if (!project) return apiError(404, "not_found", "unknown project");
      const thread = makeThread(project.id, {
        title: body.title ?? "untitled",
        kind: body.kind ?? "task",
        ...(body.groupId ? { groupId: body.groupId } : {}),
      });
      state.threads.push(thread);
      return json({ project, thread });
    }
    const m = /^\/v1\/threads\/([^/]+)(\/fork|\/prompt|\/open|\/trust|\/takeover|\/handoff|\/handoff\/undo)?$/.exec(
      url.pathname,
    );
    const thread = m ? state.threads.find((t) => t.id === decodeURIComponent(m[1] as string)) : undefined;
    if (m && !thread) return apiError(404, "not_found", "unknown thread");
    if (thread && req.method === "POST" && m?.[2] === "/fork") {
      const fork = makeThread(thread.projectId, {
        title: body.title ?? `${thread.title} (fork)`,
        kind: "fork",
        parentThreadId: thread.id,
        worktreePath: thread.worktreePath,
        branch: thread.branch,
      });
      state.threads.push(fork);
      return json({ thread: fork });
    }
    if (thread && req.method === "POST" && m?.[2] === "/prompt") return json({ ok: true, delivery: "submitted" });
    if (thread && req.method === "GET" && m?.[2] === "/handoff") {
      const [from, to] = ["claude", url.searchParams.get("to") as string];
      const working = thread.status === "working" ? [{ kind: "working", text: "Claude is still working." }] : [];
      const about = { recipient: "OpenAI", removedSecrets: 0, warnings: working };
      return json({ threadId: thread.id, from, to, text: "ALL OF THE TEXT", digest: "d1", ...about });
    }
    if (thread && req.method === "POST" && m?.[2]?.startsWith("/handoff")) {
      const { agent: _agent, ...rest } = thread;
      return json({ thread: m[2] === "/handoff" ? { ...rest, agent: body.to } : rest });
    }
    if (thread && req.method === "POST" && m?.[2] === "/takeover") {
      const killedPids = (body.processes ?? []).map((p: { pid: number }) => p.pid);
      delete thread.openElsewhere;
      return json({ ok: true, killedPids, thread });
    }
    if (thread && req.method === "POST" && (m?.[2] === "/open" || m?.[2] === "/trust")) return json({ ok: true });
    if (thread && req.method === "PATCH" && !m?.[2]) {
      if (body.title !== undefined) thread.title = body.title;
      if (body.pinned !== undefined) thread.pinned = body.pinned;
      if (body.done !== undefined) thread.status = body.done ? "done" : "idle";
      if (body.statusNote === null) delete thread.statusNote;
      else if (body.statusNote !== undefined) thread.statusNote = body.statusNote;
      if (body.groupId === null) delete thread.groupId;
      else if (body.groupId !== undefined) thread.groupId = body.groupId;
      if (body.parentThreadId === null) {
        delete thread.parentThreadId;
        thread.userDetached = true;
      } else if (body.parentThreadId !== undefined) {
        thread.parentThreadId = body.parentThreadId;
        delete thread.userDetached;
      }
      return json({ thread });
    }
    if (thread && req.method === "DELETE" && !m?.[2]) {
      if (unmerged.has(thread.id) && url.searchParams.get("force") !== "true") {
        return apiError(409, "branch_unmerged", `branch ${thread.branch} is not merged`);
      }
      state.threads = state.threads.filter((t) => t.id !== thread.id);
      return json({ threadId: thread.id, windowKilled: true, worktreeRemoved: true, branchDeleted: true });
    }
    return apiError(404, "not_found", `no route ${route}`);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handle,
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ type: "snapshot", seq: state.seq, ts: Date.now(), payload: { state } }));
      },
      close(ws) {
        sockets.delete(ws);
      },
      message() {},
    },
  });
  const url = `http://127.0.0.1:${server.port}`;

  return {
    url,
    token,
    env: { CCX_HOME: home, CCX_DAEMON_URL: url },
    get state() {
      return state;
    },
    lanes,
    requests,
    unmerged,
    emit,
    dropSockets() {
      for (const ws of sockets) ws.close(1012, "restart");
    },
    wsConnects,
    stop() {
      server.stop(true);
    },
  };
}

export function statusEvent(threadId: string, previousStatus: ThreadStatus, status: ThreadStatus) {
  return { threadId, previousStatus, status };
}
