import { readFile } from "node:fs/promises";
import { HOOK_HEADERS, routePath, TRANSCRIPT_PARAMS, type TranscriptPage } from "@ccx/protocol";
import type { McpConfig } from "./config";
import type {
  CreateGroupRequest,
  CreateThreadRequest,
  ForkThreadRequest,
  Project,
  PromptRequest,
  RenameBranchRequest,
  StateSnapshot,
  Thread,
  ThreadGroup,
  UpdateThreadRequest,
} from "./types";

/** The part of `GET /v1/state` this package reads. */
export type StateView = Pick<StateSnapshot, "projects" | "threads" | "groups">;

export type CcxErrorCode =
  | "no_daemon_url"
  | "bad_daemon_url"
  | "no_token"
  | "daemon_unreachable"
  | "daemon_timeout"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unsupported"
  | "daemon_error"
  | "bad_response";

/** An error whose message is safe and useful to show to Claude as a tool error. */
export class CcxError extends Error {
  constructor(
    readonly code: CcxErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CcxError";
  }
}

const MAX_DETAIL = 300;

function truncate(s: string): string {
  return s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Extract a human message from `{error: "..."}`, `{error: {message}}` or `{message}`. */
function errorDetail(body: unknown, fallback: string): string {
  if (isObject(body)) {
    const e = body.error;
    if (typeof e === "string") return truncate(e);
    if (isObject(e) && typeof e.message === "string") return truncate(e.message);
    if (typeof body.message === "string") return truncate(body.message);
  }
  return fallback ? truncate(fallback) : "";
}

/**
 * Accept either a bare Thread or `{ thread: Thread }` (e.g. `{project, thread}`).
 *
 * Returns `undefined` for any other 2xx body (e.g. `{ok: true}` or empty):
 * the daemon accepted the request, so the change HAS happened. Reporting that
 * as a failure would make Claude retry and, for create/fork, spawn duplicate
 * threads (worktree + tmux window each).
 */
function unwrapThread(body: unknown): Thread | undefined {
  const t = isObject(body) && isObject(body.thread) ? body.thread : body;
  if (!isObject(t) || typeof t.id !== "string") return undefined;
  return t as unknown as Thread;
}

/** Accept `{projects, threads}` at the top level or under `state`. */
function unwrapState(body: unknown): StateView {
  const s = isObject(body) && isObject(body.state) ? body.state : body;
  if (!isObject(s) || !Array.isArray(s.projects) || !Array.isArray(s.threads)) {
    throw new CcxError("bad_response", "The ccx daemon returned an unexpected /v1/state response.");
  }
  return {
    projects: s.projects as Project[],
    threads: s.threads as Thread[],
    groups: Array.isArray(s.groups) ? (s.groups as ThreadGroup[]) : [],
  };
}

function causeCode(err: unknown): string | undefined {
  if (!isObject(err)) return undefined;
  if (typeof err.code === "string") return err.code;
  return causeCode(err.cause);
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Minimal HTTP client for the ccx daemon API (see API_CONTRACT.md).
 *
 * Guarantees:
 *  - every request is bounded by a timeout (fetch + body read) — it never hangs;
 *  - the bearer token is read from disk per request and never appears in any
 *    error message, log line or tool result.
 */
export class DaemonApi {
  constructor(private readonly config: McpConfig) {}

  getState(): Promise<StateView> {
    return this.request("GET", routePath("state"), undefined, this.config.timeoutMs).then(unwrapState);
  }

  createThread(body: CreateThreadRequest): Promise<Thread | undefined> {
    return this.request("POST", routePath("createThread"), body, this.config.spawnTimeoutMs).then(unwrapThread);
  }

  forkThread(threadId: string, body: ForkThreadRequest): Promise<Thread | undefined> {
    return this.request("POST", routePath("fork", { id: threadId }), body, this.config.spawnTimeoutMs).then(
      unwrapThread,
    );
  }

  /** `POST /v1/projects/:id/groups` (set_group when the group does not exist yet). */
  async createGroup(projectId: string, body: CreateGroupRequest): Promise<ThreadGroup | undefined> {
    const res = await this.request("POST", routePath("createGroup", { id: projectId }), body, this.config.timeoutMs);
    return isObject(res) && isObject(res.group) ? (res.group as unknown as ThreadGroup) : undefined;
  }

  /** `POST /v1/threads/:id/rename-branch`. */
  renameBranch(threadId: string, body: RenameBranchRequest): Promise<Thread | undefined> {
    return this.request("POST", routePath("renameBranch", { id: threadId }), body, this.config.timeoutMs).then(
      unwrapThread,
    );
  }

  /** `POST /v1/threads/:id/prompt` (send_to_thread): how it was delivered (`submitted`, `queued`, `launched`). */
  async sendPrompt(threadId: string, body: PromptRequest): Promise<string | undefined> {
    const res = await this.request("POST", routePath("prompt", { id: threadId }), body, this.config.spawnTimeoutMs);
    return isObject(res) && typeof res.delivery === "string" ? res.delivery : undefined;
  }

  /** `GET /v1/threads/:id/transcript` (read_threads): the newest page, or the one before `cursor`. */
  async transcript(threadId: string, cursor?: string): Promise<TranscriptPage> {
    const query = cursor ? `?${new URLSearchParams({ [TRANSCRIPT_PARAMS.cursor]: cursor })}` : "";
    const path = `${routePath("transcript", { id: threadId })}${query}`;
    const res = await this.request("GET", path, undefined, this.config.timeoutMs);
    if (!isObject(res) || !Array.isArray(res.messages)) {
      throw new CcxError("bad_response", "The ccx daemon returned an unexpected transcript response.");
    }
    return res as unknown as TranscriptPage;
  }

  /** `PATCH /v1/threads/:id` (rename_thread, set_status_note, set_icon, set_group). */
  updateThread(threadId: string, body: UpdateThreadRequest): Promise<Thread | undefined> {
    return this.request("PATCH", routePath("updateThread", { id: threadId }), body, this.config.timeoutMs).then(
      unwrapThread,
    );
  }

  private baseUrl(): URL {
    const raw = this.config.daemonUrl;
    if (!raw) {
      throw new CcxError(
        "no_daemon_url",
        "CCX_DAEMON_URL is not set, so the ccx daemon cannot be reached. " +
          "These tools only work inside sessions launched by ccx (the daemon sets CCX_DAEMON_URL and CCX_THREAD_ID).",
      );
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      // Do not echo the raw value: it could carry userinfo credentials.
      throw new CcxError("bad_daemon_url", "CCX_DAEMON_URL is not a valid URL.");
    }
    // Loopback only, like the hook scripts (ADR 0002 D14): the bearer token must never leave the Mac,
    // even if CCX_DAEMON_URL comes from a hostile environment (e.g. a repo's `.claude/settings.json`).
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
      throw new CcxError(
        "bad_daemon_url",
        "CCX_DAEMON_URL must be a loopback http URL (http://127.0.0.1:<port>); refusing to send the token elsewhere.",
      );
    }
    return url;
  }

  private async readToken(): Promise<string> {
    const path = this.config.tokenPath;
    let token: string;
    try {
      token = (await readFile(path, "utf8")).trim();
    } catch (err) {
      const code = causeCode(err);
      const why = code === "ENOENT" ? "does not exist" : `could not be read (${code ?? "unknown error"})`;
      throw new CcxError(
        "no_token",
        `The ccx daemon token file ${path} ${why}. Start the ccx daemon (it creates the token) ` +
          "or set CCX_HOME to the directory that contains it.",
      );
    }
    if (!token) {
      throw new CcxError("no_token", `The ccx daemon token file ${path} is empty.`);
    }
    return token;
  }

  private async request(method: Method, path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    const base = this.baseUrl();
    const token = await this.readToken();
    const url = new URL(path.replace(/^\//, ""), base.href.endsWith("/") ? base.href : `${base.href}/`);
    const where = `${base.origin}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          // The calling thread, so the daemon can record `spawnedBy` and apply the MCP caps (ADR 0002 D17).
          ...(this.config.threadId ? { [HOOK_HEADERS.threadId]: this.config.threadId } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
      });
      text = await res.text();
    } catch (err) {
      if (controller.signal.aborted) {
        // A POST may still complete on the daemon after we give up; retrying blindly
        // would create a duplicate thread. Only GET/PATCH are safe to just retry.
        const advice =
          method === "POST"
            ? "The daemon may still finish this request: call list_threads to check before retrying, " +
              "or you may create a duplicate."
            : "It may be overloaded or stuck; try again shortly.";
        throw new CcxError(
          "daemon_timeout",
          `The ccx daemon at ${where} did not respond within ${timeoutMs} ms (${method} ${url.pathname}). ${advice}`,
        );
      }
      throw new CcxError(
        "daemon_unreachable",
        `The ccx daemon is not reachable at ${where} (${causeCode(err) ?? "connection failed"}). ` +
          "Is it running? It normally runs as a launchd agent and restarts automatically.",
      );
    } finally {
      clearTimeout(timer);
    }

    let json: unknown;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }

    if (!res.ok) {
      const detail = errorDetail(json, json === undefined ? text : "");
      const suffix = detail ? `: ${detail}` : "";
      // The daemon says why, and what to do instead.
      if (res.status === 403) throw new CcxError("forbidden", detail || "The ccx daemon refused this (HTTP 403).", 403);
      if (res.status === 401) {
        throw new CcxError(
          "unauthorized",
          `The ccx daemon rejected the token from ${this.config.tokenPath} (HTTP ${res.status})${suffix}.`,
          res.status,
        );
      }
      if (res.status === 404) {
        throw new CcxError("not_found", `Not found (HTTP 404, ${method} ${url.pathname})${suffix}`, 404);
      }
      if (res.status === 405 || res.status === 501) {
        throw new CcxError(
          "unsupported",
          `This ccx daemon does not support ${method} ${url.pathname} (HTTP ${res.status})${suffix}. ` +
            "It may be older than this MCP server; see packages/mcp/API_CONTRACT.md.",
          res.status,
        );
      }
      throw new CcxError(
        "daemon_error",
        `The ccx daemon returned HTTP ${res.status} for ${method} ${url.pathname}${suffix}`,
        res.status,
      );
    }

    // A 2xx write was applied whatever its body says; only reads need valid JSON.
    if (json === undefined && text && method === "GET") {
      throw new CcxError("bad_response", `The ccx daemon returned non-JSON for ${method} ${url.pathname}.`);
    }
    return json;
  }
}
