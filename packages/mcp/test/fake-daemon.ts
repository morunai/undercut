import type { TranscriptMessage } from "@ccx/protocol";
import type { Server } from "bun";
import type { Project, Thread, ThreadGroup } from "../src/types";

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
  contentType: string | null;
  /** X-Ccx-Thread-Id: the calling thread (absent outside ccx sessions). */
  threadHeader: string | null;
  body: unknown;
}

export type Override = (req: RecordedRequest) => Response | Promise<Response> | undefined;

export const TOKEN = "test-token-s3cr3t-do-not-leak";

export function makeThread(partial: Partial<Thread> & Pick<Thread, "id" | "projectId" | "title">): Thread {
  return {
    kind: "issue",
    worktreePath: `/tmp/wt/${partial.id}`,
    branch: `ccx/${partial.id}`,
    tmuxWindow: partial.id,
    status: "idle",
    sessionIds: [`s-${partial.id}`],
    activeSessionId: `s-${partial.id}`,
    pinned: false,
    createdAt: 1_796_000_000_000,
    updatedAt: 1_796_000_000_000,
    ...partial,
  };
}

const T0 = 1_796_000_000_000;

export function seedState(): { projects: Project[]; threads: Thread[]; groups: ThreadGroup[] } {
  return {
    groups: [
      { id: "g1", projectId: "p1", name: "Auth", color: "violet", order: 0, collapsed: false, createdAt: T0 },
      { id: "g2", projectId: "p2", name: "Cart", color: "violet", order: 0, collapsed: false, createdAt: T0 },
    ],
    projects: [
      { id: "p1", name: "my-app", repoPath: "/src/my-app", createdAt: T0, pinned: true },
      { id: "p2", name: "Billing", repoPath: "/src/billing-svc", createdAt: T0, pinned: false },
    ],
    threads: [
      makeThread({ id: "t1", projectId: "p1", title: "feat-auth", status: "working" }),
      makeThread({
        id: "t2",
        projectId: "p1",
        title: "try Redis",
        kind: "fork",
        parentThreadId: "t1",
        status: "needs_input",
        statusNote: "waiting on CI",
      }),
      makeThread({ id: "t3", projectId: "p1", title: "fix-cart", status: "done" }),
      makeThread({ id: "t4", projectId: "p2", title: "invoice export", status: "failed" }),
    ],
  };
}

/**
 * In-memory fake of the ccx daemon's HTTP API: the routes this package uses (@ccx/protocol ROUTES
 * state, createThread, fork, updateThread), answering with the protocol response shapes.
 */
export class FakeDaemon {
  readonly requests: RecordedRequest[] = [];
  state = seedState();
  override: Override | undefined;
  /** Pages by thread id, newest first; the cursor is the index of the page. */
  transcripts: Record<string, TranscriptMessage[][]> = {};
  private server: Server<undefined> | undefined;
  private nextId = 100;

  start(): this {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => this.handle(r) });
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${this.server?.port}`;
  }

  get port(): number {
    return this.server?.port ?? 0;
  }

  stop(): void {
    this.server?.stop(true);
  }

  reset(): void {
    this.requests.length = 0;
    this.state = seedState();
    this.override = undefined;
    this.transcripts = {};
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const text = await req.text();
    const rec: RecordedRequest = {
      method: req.method,
      path: url.pathname,
      authorization: req.headers.get("authorization"),
      contentType: req.headers.get("content-type"),
      threadHeader: req.headers.get("x-ccx-thread-id"),
      body: text ? JSON.parse(text) : undefined,
    };
    this.requests.push(rec);

    if (this.override) {
      const r = await this.override(rec);
      if (r) return r;
    }
    if (rec.authorization !== `Bearer ${TOKEN}`) {
      return Response.json({ error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
    }

    const parts = url.pathname.split("/").filter(Boolean); // ["v1", "threads", ":id", "fork"]
    const body = (rec.body ?? {}) as Record<string, unknown>;

    if (req.method === "GET" && url.pathname === "/v1/state") {
      return Response.json(this.state);
    }
    if (req.method === "POST" && url.pathname === "/v1/threads") {
      const t = makeThread({
        id: `t${this.nextId++}`,
        projectId: String(body.projectId),
        title: String(body.title),
        kind: (body.kind as Thread["kind"]) ?? "task",
        status: body.prompt ? "working" : "idle",
      });
      // Like the daemon: no worktree (claude in repoPath) unless the request asks for one.
      if (body.worktree !== true) {
        delete t.worktreePath;
        delete t.branch;
      }
      this.state.threads.push(t);
      const project = this.state.projects.find((p) => p.id === t.projectId);
      return Response.json({ project, thread: t }, { status: 201 }); // CreateThreadResponse
    }
    if (req.method === "POST" && parts[1] === "projects" && parts[3] === "groups") {
      const group: ThreadGroup = {
        id: `g${this.state.groups.length + 1}`,
        projectId: decodeURIComponent(String(parts[2])),
        name: String(body.name),
        color: "pink",
        order: 1,
        collapsed: false,
        createdAt: T0,
      };
      this.state.groups.push(group);
      return Response.json({ group }, { status: 201 }); // GroupResponse
    }
    if (parts[0] === "v1" && parts[1] === "threads" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const existing = this.state.threads.find((t) => t.id === id);
      if (!existing)
        return Response.json({ error: { code: "not_found", message: `no thread ${id}` } }, { status: 404 });

      if (req.method === "GET" && parts[3] === "transcript") {
        const pages = this.transcripts[id] ?? [];
        const i = Number(url.searchParams.get("cursor") ?? 0);
        return Response.json({
          threadId: id,
          sessionId: existing.activeSessionId ?? "",
          messages: pages[i] ?? [],
          ...(i + 1 < pages.length ? { nextCursor: String(i + 1) } : {}),
        });
      }
      if (req.method === "POST" && parts[3] === "fork" && parts.length === 4) {
        const t = makeThread({
          id: `t${this.nextId++}`,
          projectId: existing.projectId,
          title: String(body.title),
          kind: "fork",
          parentThreadId: existing.id,
          status: body.prompt ? "working" : "idle",
        });
        this.state.threads.push(t);
        return Response.json({ thread: t }, { status: 201 }); // ForkThreadResponse
      }
      if (req.method === "POST" && parts[3] === "prompt") {
        return Response.json({ ok: true, delivery: "submitted" }); // PromptResponse
      }
      if (req.method === "POST" && parts[3] === "rename-branch") {
        existing.branch = String(body.name);
        return Response.json({ thread: existing }); // UpdateThreadResponse
      }
      if (req.method === "PATCH" && parts.length === 3) {
        if ("title" in body) existing.title = String(body.title);
        if (body.groupId === null) delete existing.groupId;
        else if (typeof body.groupId === "string") existing.groupId = body.groupId;
        if ("statusNote" in body) {
          if (body.statusNote === null) delete existing.statusNote;
          else existing.statusNote = String(body.statusNote);
        }
        // As the daemon does for a request that names a calling thread.
        if (typeof body.icon === "string" && existing.icon?.setBy !== "user") {
          existing.icon = { kind: body.icon, setBy: "claude" };
        }
        return Response.json({ thread: existing }); // UpdateThreadResponse
      }
    }
    return Response.json({ error: { code: "not_found", message: "no such route" } }, { status: 404 });
  }
}

/** Non-null assertion for tests that fails loudly instead of lying to the type checker. */
export function must<T>(v: T | null | undefined): T {
  if (v === undefined || v === null) throw new Error("expected a value");
  return v;
}
