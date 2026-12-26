/** HTTP client the CLI uses to talk to a running daemon (bearer token from $CCX_HOME/token). */
import { readFileSync } from "node:fs";
import {
  AGENT_HEADER,
  type CreateGroupRequest,
  type CreateProjectRequest,
  type CreateProjectResponse,
  type CreateThreadRequest,
  type CreateThreadResponse,
  DELETE_FORCE_PARAM,
  type DeleteGroupResponse,
  type DeleteProjectResponse,
  type DeleteThreadResponse,
  type ErrorResponse,
  type ForkThreadRequest,
  type ForkThreadResponse,
  type GroupResponse,
  HANDOFF_PARAMS,
  type HandoffPreview,
  type HandoffRequest,
  type HealthResponse,
  type Job,
  type JobAccepted,
  LANE_PARAMS,
  type LaneShellResponse,
  type ListLanesResponse,
  type OkResponse,
  type PromptRequest,
  type PromptResponse,
  ROUTES,
  routePath,
  type StateSnapshot,
  type TakeoverRequest,
  type TakeoverResponse,
  type UpdateGroupRequest,
  type UpdateProjectRequest,
  type UpdateProjectResponse,
  type UpdateThreadRequest,
  type UpdateThreadResponse,
  WS_SINCE_PARAM,
} from "@ccx/protocol";
import { type EnvSource, loopbackOrigin, parsePort, resolvePaths } from "../config";
import { CliError, EXIT } from "./errors";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Daemon base URL: CCX_DAEMON_URL if set (claude windows have it), else http://127.0.0.1:$CCX_PORT. Loopback only. */
export function daemonUrl(env: EnvSource): string {
  const origin = loopbackOrigin(env.CCX_DAEMON_URL || `http://127.0.0.1:${parsePort(env.CCX_PORT)}`);
  if (origin === undefined) {
    throw new CliError(
      "CCX_DAEMON_URL must be a loopback http URL (http://127.0.0.1:<port>); refusing to send the token elsewhere",
      EXIT.usage,
    );
  }
  return origin;
}

/** Read (never create) the bearer token. Creating it is the daemon's job (0600, config/token.ts). */
export function readToken(tokenPath: string): string {
  let token: string;
  try {
    token = readFileSync(tokenPath, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError(`no token at ${tokenPath}; start the daemon once (\`ccx daemon\`)`, EXIT.unavailable);
    }
    throw new CliError(`cannot read token at ${tokenPath}: ${(err as Error).message}`);
  }
  if (!token) throw new CliError(`token file ${tokenPath} is empty`);
  return token;
}

/** Codex sets one of these for every command it runs, Claude Code CLAUDECODE. */
const CODEX_SHELL = ["CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"];

/** The coding agent that runs the command, not a person: AgentInfo.id. One that runs in the other's shell counts too. */
export function agentOfShell(env: EnvSource): string | undefined {
  if (CODEX_SHELL.some((name) => env[name])) return "codex";
  return env.CLAUDECODE ? "claude" : undefined;
}

export class DaemonClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly tokenPath: string,
    private readonly fetchImpl: FetchLike = fetch,
    /** The coding agent whose shell this runs in. */
    private readonly agent?: string,
  ) {}

  static fromEnv(env: EnvSource, fetchImpl?: FetchLike): DaemonClient {
    const { tokenPath } = resolvePaths(env);
    return new DaemonClient(daemonUrl(env), readToken(tokenPath), tokenPath, fetchImpl, agentOfShell(env));
  }

  /** ws:// URL for WS /v1/events (token goes in the Authorization header, never the URL). */
  eventsUrl(since?: number): string {
    const url = new URL(ROUTES.events.path, this.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (since !== undefined) url.searchParams.set(WS_SINCE_PARAM, String(since));
    return url.toString();
  }

  authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, ...(this.agent ? { [AGENT_HEADER]: this.agent } : {}) };
  }

  health(): Promise<HealthResponse> {
    return this.request("GET", routePath("health"));
  }

  state(): Promise<StateSnapshot> {
    return this.request("GET", routePath("state"));
  }

  createProject(req: CreateProjectRequest): Promise<CreateProjectResponse> {
    return this.request("POST", routePath("createProject"), req);
  }

  updateProject(id: string, req: UpdateProjectRequest): Promise<UpdateProjectResponse> {
    return this.request("PATCH", routePath("updateProject", { id }), req);
  }

  /** Waits for a long removal (202 JobAccepted) by following its job until it finished. */
  async deleteProject(id: string, force: boolean, pollMs = 500): Promise<DeleteProjectResponse> {
    const query = force ? `?${DELETE_FORCE_PARAM}=true` : "";
    const res = await this.request<DeleteProjectResponse | JobAccepted>(
      "DELETE",
      `${routePath("deleteProject", { id })}${query}`,
    );
    if (!("jobId" in res)) return res;
    for (;;) {
      const job = await this.request<Job>("GET", routePath("getJob", { id: res.jobId }));
      if (job.state === "succeeded" && job.result) return job.result;
      if (job.state === "failed") {
        const code = job.error?.code ?? "internal";
        throw new CliError(`${job.error?.message ?? "the removal failed"} (${code})`, EXIT.error, code);
      }
      await Bun.sleep(pollMs);
    }
  }

  createGroup(projectId: string, req: CreateGroupRequest): Promise<GroupResponse> {
    return this.request("POST", routePath("createGroup", { id: projectId }), req);
  }

  updateGroup(id: string, req: UpdateGroupRequest): Promise<GroupResponse> {
    return this.request("PATCH", routePath("updateGroup", { id }), req);
  }

  deleteGroup(id: string): Promise<DeleteGroupResponse> {
    return this.request("DELETE", routePath("deleteGroup", { id }));
  }

  createThread(req: CreateThreadRequest): Promise<CreateThreadResponse> {
    return this.request("POST", routePath("createThread"), req);
  }

  fork(id: string, req: ForkThreadRequest): Promise<ForkThreadResponse> {
    return this.request("POST", routePath("fork", { id }), req);
  }

  updateThread(id: string, req: UpdateThreadRequest): Promise<UpdateThreadResponse> {
    return this.request("PATCH", routePath("updateThread", { id }), req);
  }

  open(id: string): Promise<OkResponse> {
    return this.request("POST", routePath("openThread", { id }));
  }

  adopt(id: string, force = false): Promise<OkResponse> {
    return this.request("POST", `${routePath("adoptThread", { id })}${force ? "?force=true" : ""}`);
  }

  takeover(id: string, req: TakeoverRequest): Promise<TakeoverResponse> {
    return this.request("POST", routePath("takeoverThread", { id }), req);
  }

  handoffPreview(id: string, to: string): Promise<HandoffPreview> {
    const query = new URLSearchParams({ [HANDOFF_PARAMS.to]: to });
    return this.request("GET", `${routePath("handoffPreview", { id })}?${query}`);
  }

  handOver(id: string, req: HandoffRequest): Promise<UpdateThreadResponse> {
    return this.request("POST", routePath("handoff", { id }), req);
  }

  undoHandoff(id: string): Promise<UpdateThreadResponse> {
    return this.request("POST", routePath("undoHandoff", { id }));
  }

  prompt(id: string, req: PromptRequest): Promise<PromptResponse> {
    return this.request("POST", routePath("prompt", { id }), req);
  }

  /** Q12: the human answers the folder-trust dialog on screen. */
  trust(id: string): Promise<OkResponse> {
    return this.request("POST", routePath("trustThread", { id }));
  }

  /** ADR 0003: observed lanes, optionally of one thread / project. */
  lanes(filter: { threadId?: string; projectId?: string } = {}): Promise<ListLanesResponse> {
    const q = new URLSearchParams();
    if (filter.threadId) q.set(LANE_PARAMS.threadId, filter.threadId);
    if (filter.projectId) q.set(LANE_PARAMS.projectId, filter.projectId);
    const query = q.size ? `?${q}` : "";
    return this.request("GET", `${routePath("lanes")}${query}`);
  }

  /** ADR 0003: make sure the lane has a shell window in session `ccx`. */
  laneShell(id: string): Promise<LaneShellResponse> {
    return this.request("POST", routePath("laneShell", { id }));
  }

  deleteThread(id: string, force: boolean): Promise<DeleteThreadResponse> {
    const query = force ? `?${DELETE_FORCE_PARAM}=true` : "";
    return this.request("DELETE", `${routePath("deleteThread", { id })}${query}`);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { ...this.authHeaders(), accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new CliError(
        `daemon not reachable at ${this.baseUrl} (${(err as Error).message}); is \`ccx daemon\` running?`,
        EXIT.unavailable,
      );
    }
    const text = await res.text();
    if (!res.ok) throw this.apiError(res.status, text);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError(`${method} ${path}: daemon sent invalid JSON (HTTP ${res.status})`);
    }
  }

  private apiError(status: number, text: string): CliError {
    let code: string | undefined;
    let message = `HTTP ${status}`;
    try {
      const err = (JSON.parse(text) as Partial<ErrorResponse>).error;
      if (err && typeof err.code === "string") {
        code = err.code;
        message = typeof err.message === "string" && err.message ? err.message : err.code;
      }
    } catch {
      // Non-JSON error body: keep the status line only.
    }
    if (status === 401) {
      return new CliError(
        `unauthorized: the daemon rejected the token in ${this.tokenPath} (was it regenerated?)`,
        EXIT.error,
        code ?? "unauthorized",
      );
    }
    return new CliError(message, EXIT.error, code);
  }
}
