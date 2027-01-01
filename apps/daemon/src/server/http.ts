import { isAbsolute } from "node:path";
import {
  AGENT_HEADER,
  BRANCH_LIMIT_MAX,
  BRANCH_PARAMS,
  type ClaudeLaunchSettings,
  DELETE_BRANCH_TIP_PARAM,
  DELETE_CHOICE_PARAMS,
  DELETE_FORCE_PARAM,
  type DeleteThreadRequest,
  type ErrorResponse,
  type FolderAccess,
  type FolderAccessResponse,
  FS_PARAMS,
  HANDOFF_PARAMS,
  type HandoffPreview,
  type HealthResponse,
  HISTORY_LIMIT_MAX,
  HISTORY_PARAMS,
  HOOK_HEADERS,
  type HookIngestRequest,
  type JobAccepted,
  LANE_PARAMS,
  type Lane,
  type LaneShellResponse,
  type ListAgentsResponse,
  type ListLanesResponse,
  type ListModelsResponse,
  MODEL_PARAMS,
  type OkResponse,
  type OutsideSessionsSettings,
  type Prerequisites,
  type PrerequisitesResponse,
  type ProcessIdentity,
  type PromptResponse,
  ROUTES,
  type SetModelResponse,
  type ShellCount,
  type TakeoverResponse,
  type Thread,
  type ThreadFolderResponse,
  type ThreadIconSetBy,
  UPLOAD_PARAMS,
  type UpdateThreadResponse,
  WS_SINCE_PARAM,
} from "@ccx/protocol";
import type { Server } from "bun";
import type { PeerVerdict } from "../config/whois";
import { CcxError, notImplemented, toCcxError } from "../errors";
import type { RemoteFiles } from "../files/service";
import { createHookRoutes, HOOK_MAX_BODY_BYTES } from "../hooks/routes";
import { type PrerequisiteCache, readiness } from "../install/prereqs";
import type {
  AvailableAgents,
  Clock,
  DeleteThreadChoices,
  HandoffService,
  HookIngest,
  PermissionBroker,
  SpawnOrigin,
  ThreadService,
  TranscriptTailer,
} from "../interfaces";
import { JOB_SYNC_MS, type JobService, settleWithin } from "../jobs/service";
import { LANE_ID_RE } from "../lanes/scan";
import type { PairingService } from "../pairing/service";
import { type PtyWsData, type PtyWsHandler, ptyUpgradeData } from "../pty/ws";
import type { AuxTerminals } from "../terminals/service";
import type { AgentWall } from "../threads/agent-wall";
import type { ThreadChangesReader } from "../threads/changes";
import type { HistoryQuery, HistoryService } from "../threads/history";
import type { ThreadMessages } from "../threads/messages";
import type { ModelList } from "../threads/models";
import type { ModelChoice } from "../tmux/inject";
import { handleMediaRequest, handleTranscriptRequest } from "../transcripts/route";
import type { UsageService } from "../usage/service";
import { DAEMON_BUILT_AT } from "../version";
import { bearerFromHeader, bearerFromWsProtocol, constantTimeEqual } from "./auth";
import { AuthFailureLimiter, hasSecretQuery, hostAllowed, originAllowed } from "./guards";
import { type Match, PARAM_RE, Router } from "./router";
import { DEFAULT_MAX_BODY_BYTES, readJson, validateBody } from "./validate";
import { parseSince, selectSubprotocol, type WsData } from "./ws";

/** Header carrying CCX_THREAD_ID for hook ingest (HOOK_HEADERS.threadId, lower-cased). */
export const THREAD_ID_HEADER = HOOK_HEADERS.threadId.toLowerCase();

/** Statusline relay route (ROUTES.statusline). */
export const STATUSLINE_PATH = ROUTES.statusline.path;

/**
 * ADR 0002 D1: the listener class decides which endpoints exist on it. `local` = 127.0.0.1 (hooks,
 * statusline, MCP, CLI, desktop, PTY); `remote` = the Tailscale listener (iOS, incl. the thread and lane PTYs
 * since DECISIONS-2026-12-13 "PTY over Tailscale"). Local-only endpoints (hook ingest, statusline) answer 404 on
 * `remote`, and the WS bearer subprotocol is honoured on `local` only (0002 D10).
 */
export type ListenerClass = "local" | "remote";

export interface HttpDeps {
  /** The bearer token, or a getter for the current one (rotation, C13). */
  token: string | (() => string);
  /** Default `local`. */
  listener?: ListenerClass;
  threads: ThreadService;
  /** Absent → hooks are validated and acknowledged only. */
  hooks?: HookIngest;
  /** Absent → POST /v1/permissions/:id answers 501. */
  permissions?: PermissionBroker;
  /** Absent → GET /v1/threads/:id/transcript answers 501. */
  transcripts?: Pick<TranscriptTailer, "page" | "resolvePath">;
  /**
   * WS /v1/threads/:id/pty and WS /v1/lanes/:id/pty are served only when true (a PtyWsHandler is mounted), on
   * both listeners (DECISIONS-2026-12-13 "PTY over Tailscale": token + whois + Host/Origin guards still apply).
   */
  pty?: boolean;
  /** ADR 0003 lanes. Absent → GET /v1/lanes answers an empty list and the lane routes 501. */
  lanes?: LaneRoutes;
  /** Child terminals (terminals/service.ts AuxTerminals). Absent → the terminal routes answer 501. */
  terminals?: TerminalRoutes;
  /** GET /v1/threads/:id/changes (threads/changes.ts). Absent → 501. */
  changes?: Pick<ThreadChangesReader, "read">;
  /** GET /v1/threads/:id/folder: where the thread's terminal is now. Absent → 501. */
  threadFolder?: (threadId: string) => Promise<string | undefined>;
  /** Prompts of another thread's Claude, and the reports they ask for (threads/messages.ts). Absent → 501. */
  messages?: Pick<ThreadMessages, "send" | "expect" | "wasRead">;
  /** GET /v1/models (threads/models.ts). Absent → 501. */
  models?: Pick<ModelList, "list">;
  /** GET /v1/agents (agents-info.ts). Absent → 501. */
  agents?: Pick<AvailableAgents, "refresh">;
  /** GET, POST /v1/threads/:id/handoff, POST …/undo (handoff/service.ts). Absent → 501. */
  handoffs?: Pick<HandoffService, "preview" | "start" | "undo">;
  /** What a request from an agent's own tools may touch (threads/agent-wall.ts). Absent: everything. */
  wall?: Pick<AgentWall, "agentOf" | "check" | "concerns" | "seen" | "started" | "hides">;
  /** POST /v1/threads/:id/takeover. Absent → 501. */
  takeover?: (threadId: string, confirmed: ProcessIdentity[]) => Promise<{ killedPids: number[]; thread: Thread }>;
  /**
   * Startup gate ("reconcile before serving"): until it returns true every route except /v1/health answers
   * 503 `unavailable`. Hook scripts treat that as "no daemon" (fail safe: the TUI keeps its own prompt).
   */
  ready?: () => boolean;
  clock?: Clock;
  health: { version: string; startedAt: number; build?: string; capabilities?: string[] };
  /** macOS privacy folders (access/folders.ts): listed in GET /v1/health, probed by POST /v1/folder-access. */
  folderAccess?: FolderAccessRoutes;
  /** HealthResponse.fullDiskAccess (access/helper.ts); undefined while unknown. */
  fullDiskAccess?: () => HealthResponse["fullDiskAccess"];
  /**
   * Pairing and device tokens (pairing/service.ts). Absent → the pairing routes answer 501 and only the Mac's own
   * token authenticates.
   */
  pairing?: PairingRoutes;
  /** GET /v1/threads/:id/history, GET/POST /v1/threads/:id/scroll (threads/history.ts). Absent → 501. */
  history?: Pick<HistoryService, "search" | "position" | "scroll">;
  /** HealthResponse.prerequisites / ready, POST /v1/prerequisites (install/prereqs.ts). */
  prerequisites?: Pick<PrerequisiteCache, "get" | "refresh">;
  /** HealthResponse.shells: ccx's live panes, counted in the background (health never runs tmux). */
  shells?: () => ShellCount | undefined;
  /** Long operations (project removal): 202 + GET /v1/jobs/:id. Absent → project removal answers when done. */
  jobs?: Pick<JobService, "start" | "get">;
  /** How long DELETE /v1/projects/:id waits before answering 202 (default JOB_SYNC_MS, 1 s). */
  jobSyncMs?: number;
  /** GET/POST /v1/threads/:id/size-control (PtyWsHandler). Absent → 501. */
  sizeControl?: Pick<PtyWsHandler, "sizeControl" | "giveSizeControl">;
  /** GET/PUT /v1/settings/claude (threads/claude-settings.ts). Absent → 501. */
  /** GET /v1/usage and /v1/usage/limits (usage/service.ts). Absent → 501. */
  usage?: Pick<UsageService, "isRange" | "summary" | "accounts">;
  claudeSettings?: {
    get(): ClaudeLaunchSettings;
    set(next: ClaudeLaunchSettings): ClaudeLaunchSettings;
  };
  /** GET/PUT /v1/settings/outside-sessions (install/outside.ts). Absent → 501. */
  outsideSessions?: {
    get(): Promise<OutsideSessionsSettings>;
    set(enabled: boolean): Promise<OutsideSessionsSettings>;
  };
  /** GET /v1/fs/list|stat|file, POST /v1/uploads (files/service.ts). Absent → 501. */
  files?: Pick<RemoteFiles, "list" | "stat" | "file" | "upload">;
  maxBodyBytes?: number;
  /**
   * C15 (remote listener only): Tailscale whois login check of the peer address, before authentication.
   * `forbidden` → 403, `unavailable` → 503 (fail closed). Absent → no check (tests, loopback).
   */
  peerCheck?: (ip: string) => Promise<PeerVerdict>;
  /** C14: failed authentications per remote address (remote listener only). Default: 10 per 10 minutes. */
  authFailures?: AuthFailureLimiter;
  /** Never receives the token or request headers. */
  log?: (message: string, err?: unknown) => void;
}

/** What the child-terminal routes need (AuxTerminals). */
export type TerminalRoutes = Pick<AuxTerminals, "list" | "create" | "rename" | "delete">;

/** What the folder-access routes need (FolderAccess). */
export interface FolderAccessRoutes {
  list(): FolderAccess[];
  refresh(): Promise<FolderAccess[]>;
}

/** What the pairing routes and device-token authentication need (PairingService). */
export type PairingRoutes = Pick<
  PairingService,
  "offer" | "cancel" | "pending" | "approve" | "deny" | "devices" | "revoke" | "claim" | "poll" | "authenticate"
> & { fingerprint(): string };

/**
 * Who a request authenticated as: the Mac's own token (`$CCX_HOME/token`), a paired device's token, or nobody (only
 * the two pairing claim routes run without a credential).
 */
export type Credential = { kind: "main" } | { kind: "device"; deviceId: string } | { kind: "none" };

/** What the lane routes need (LaneTracker). */
export interface LaneRoutes {
  list(filter: { threadId?: string; projectId?: string }): Lane[];
  openShell(laneId: string): Promise<{ lane: Lane; created: boolean }>;
}

/** Per-connection data of either websocket (events stream or PTY). */
export type AnyWsData = WsData | PtyWsData;

interface Ctx {
  req: Request;
  url: URL;
  server: Server<AnyWsData>;
  cred: Credential;
  /** Peer address (remote listener), "" on loopback. */
  addr: string;
}

/** Silence allowed in the middle of an upload or a download. */
const TRANSFER_IDLE_SECONDS = 120;
/** A request without a body is silent while it is worked on: removing a large folder takes longer than Bun's 10 s. */
const WORK_SECONDS = 240;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

/** Smaller answers fit in a packet or two as they are. */
const GZIP_MIN_BYTES = 1400;

/** JSON for a phone or another Mac: the state of many threads is hundreds of KB, most of it repeated keys. */
async function compressed(req: Request, res: Response): Promise<Response> {
  if (!/\bgzip\b/i.test(req.headers.get("accept-encoding") ?? "")) return res;
  if (!res.headers.get("content-type")?.startsWith("application/json")) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const small = body.length < GZIP_MIN_BYTES;
  const headers = new Headers(res.headers);
  headers.set("vary", "accept-encoding");
  if (!small) headers.set("content-encoding", "gzip");
  return new Response(small ? body : Bun.gzipSync(body, { level: 5 }), { status: res.status, headers });
}

export function errorResponse(err: CcxError, headers: Record<string, string> = {}, status = err.status): Response {
  const body: ErrorResponse = err.toResponse();
  return json(body, status, headers);
}

const UNAUTHORIZED = () =>
  errorResponse(new CcxError("unauthorized", "missing or invalid bearer token"), {
    "www-authenticate": 'Bearer realm="ccx"',
  });

function parseForce(url: URL): boolean {
  const raw = url.searchParams.get(DELETE_FORCE_PARAM);
  if (raw === null || raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1" || raw === "") return true;
  throw new CcxError("bad_request", `${DELETE_FORCE_PARAM} must be true or false`);
}

/**
 * DELETE /v1/threads/:id (and its preview) choices: the DeleteThreadRequest body overrides the query parameters
 * (DELETE_CHOICE_PARAMS); `force=true` (legacy) sets all three.
 */
function parseDeleteChoices(url: URL, input: DeleteThreadRequest = {}): DeleteThreadChoices {
  const force = parseForce(url);
  const choices: DeleteThreadChoices = { force };
  for (const key of Object.values(DELETE_CHOICE_PARAMS)) {
    const raw = url.searchParams.get(key);
    let value: boolean | undefined = input[key];
    if (value === undefined && raw !== null) {
      if (raw === "true" || raw === "1" || raw === "") value = true;
      else if (raw === "false" || raw === "0") value = false;
      else throw new CcxError("bad_request", `${key} must be true or false`);
    }
    if (value !== undefined) choices[key] = value;
  }
  const tip = input.branchTip ?? url.searchParams.get(DELETE_BRANCH_TIP_PARAM) ?? undefined;
  if (tip !== undefined) {
    if (!/^[0-9a-f]{4,64}$/.test(tip)) throw new CcxError("bad_request", "branchTip must be a commit id");
    choices.branchTip = tip;
  }
  if (input.removeLanes) choices.removeLanes = input.removeLanes;
  if (input.deleteLaneBranches) choices.deleteLaneBranches = input.deleteLaneBranches;
  return choices;
}

/** GET /v1/projects/:id/branches query (BRANCH_PARAMS). */
function parseBranchQuery(url: URL): { q?: string; title?: string; limit?: number } {
  const p = url.searchParams;
  const q = p.get(BRANCH_PARAMS.q) ?? "";
  const title = p.get(BRANCH_PARAMS.title) ?? "";
  const rawLimit = p.get(BRANCH_PARAMS.limit);
  if (q.length > 255 || title.length > 200) throw new CcxError("bad_request", "q or title too long");
  let limit: number | undefined;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d{1,5}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > BRANCH_LIMIT_MAX) {
      throw new CcxError("bad_request", `limit must be 1-${BRANCH_LIMIT_MAX}`);
    }
    limit = Number(rawLimit);
  }
  return { ...(q ? { q } : {}), ...(title ? { title } : {}), ...(limit !== undefined ? { limit } : {}) };
}

/** Health fields for the tool check: absent until it ran once. */
function prerequisiteFields(p: Prerequisites | undefined): Pick<HealthResponse, "prerequisites" | "ready"> {
  return p ? { prerequisites: p, ready: readiness(p) } : { ready: readiness(undefined) };
}

/** GET /v1/threads/:id/history query (HISTORY_PARAMS). */
function parseHistoryQuery(url: URL): HistoryQuery {
  const p = url.searchParams;
  const q = p.get(HISTORY_PARAMS.q);
  if (q === null || q === "") throw new CcxError("bad_request", "q is required");
  const flag = (name: string) => {
    const v = p.get(name);
    if (v === null || v === "false" || v === "0") return false;
    if (v === "true" || v === "1" || v === "") return true;
    throw new CcxError("bad_request", `${name} must be true or false`);
  };
  const int = (name: string, max: number): number | undefined => {
    const v = p.get(name);
    if (v === null || v === "") return undefined;
    if (!/^\d{1,5}$/.test(v) || Number(v) > max) throw new CcxError("bad_request", `${name} must be 0-${max}`);
    return Number(v);
  };
  const limit = int(HISTORY_PARAMS.limit, HISTORY_LIMIT_MAX);
  const context = int(HISTORY_PARAMS.context, 10);
  return {
    q,
    regex: flag(HISTORY_PARAMS.regex),
    caseSensitive: flag(HISTORY_PARAMS.case),
    ...(limit !== undefined ? { limit: Math.max(1, limit) } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

/** Thread id of a wrapped hook: header and body must agree; both absent = unmanaged session (principle 4). */
function resolveHookThreadId(req: Request, bodyThreadId: string | undefined): string | undefined {
  const header = req.headers.get(THREAD_ID_HEADER) ?? undefined;
  if (header !== undefined && !PARAM_RE.test(header)) throw new CcxError("bad_request", "invalid thread id header");
  if (bodyThreadId !== undefined && !PARAM_RE.test(bodyThreadId)) throw new CcxError("bad_request", "invalid threadId");
  if (header !== undefined && bodyThreadId !== undefined && header !== bodyThreadId) {
    throw new CcxError("bad_request", "threadId in header and body differ");
  }
  return bodyThreadId ?? header;
}

/**
 * ADR 0002 D17: packages/mcp sends the calling thread (CCX_THREAD_ID) in X-Ccx-Thread-Id on every call. On the
 * thread-creating routes that makes the request an MCP spawn: capped, audited and recorded as `spawnedBy`.
 */
function spawnOrigin(req: Request): SpawnOrigin {
  const caller = req.headers.get(THREAD_ID_HEADER);
  if (caller === null) return {};
  if (!PARAM_RE.test(caller)) throw new CcxError("bad_request", "invalid thread id header");
  return { spawnedBy: caller };
}

/** Who a thread update comes from: Claude when the MCP server names its thread (as in `spawnOrigin`), else the user. */
function updatedBy(req: Request): ThreadIconSetBy {
  return spawnOrigin(req).spawnedBy === undefined ? "user" : "claude";
}

function checkLaneId(id: string): string {
  if (!LANE_ID_RE.test(id)) throw new CcxError("bad_request", `invalid lane id "${id}"`);
  return id;
}

const NOT_FOUND = (path: string) => errorResponse(new CcxError("not_found", `no route ${path}`));

/** Build the request handler of one listener. Auth runs before routing. */
function fullDiskAccessField(info: HealthResponse["fullDiskAccess"]): Pick<HealthResponse, "fullDiskAccess"> {
  return info ? { fullDiskAccess: info } : {};
}

export function createFetchHandler(deps: HttpDeps) {
  /** What to call with the new thread when its maker wants to hear how it ended. */
  const reportsTo = (origin: SpawnOrigin, wanted: boolean | undefined): ((threadId: string) => void) | undefined => {
    if (!wanted) return undefined;
    const to = origin.spawnedBy;
    if (to === undefined) throw new CcxError("bad_request", "reportBack needs a calling thread");
    const messages = deps.messages;
    if (!messages) throw notImplemented("messages between threads");
    return (threadId) => messages.expect(to, threadId);
  };
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const listener: ListenerClass = deps.listener ?? "local";
  const local = listener === "local";
  const clock = deps.clock ?? { now: () => Date.now() };
  const authFailures = local ? undefined : (deps.authFailures ?? new AuthFailureLimiter(clock));
  const body = async <N extends Parameters<typeof validateBody>[0]>(req: Request, name: N) =>
    validateBody(name, await readJson(req, maxBody));
  const noHooks: HookIngest = { ingest: async () => ({ ok: true }) };
  const hookRoutes = createHookRoutes({
    hooks: deps.hooks ?? noHooks,
    clock,
    maxBodyBytes: Math.min(maxBody, HOOK_MAX_BODY_BYTES),
    ...(deps.log ? { log: deps.log } : {}),
  });

  const router = new Router<Ctx>()
    .add("GET", ROUTES.health.path, () => {
      const res: HealthResponse = {
        ok: true,
        version: deps.health.version,
        pid: process.pid,
        startedAt: deps.health.startedAt,
        executable: process.execPath,
        ...(deps.health.build ? { build: deps.health.build } : {}),
        ...(DAEMON_BUILT_AT !== undefined ? { builtAt: DAEMON_BUILT_AT } : {}),
        ...(deps.health.capabilities ? { capabilities: deps.health.capabilities } : {}),
        ...(deps.folderAccess ? { folderAccess: deps.folderAccess.list() } : {}),
        ...fullDiskAccessField(deps.fullDiskAccess?.()),
        ...(deps.pairing ? { fingerprint: deps.pairing.fingerprint() } : {}),
        ...(deps.prerequisites ? prerequisiteFields(deps.prerequisites.get()) : {}),
        ...(deps.shells?.() ? { shells: deps.shells() as ShellCount } : {}),
      };
      return json(res);
    })
    .add("POST", ROUTES.prerequisites.path, async () => {
      if (!deps.prerequisites) throw notImplemented("prerequisite checks");
      const prerequisites = await deps.prerequisites.refresh();
      const res: PrerequisitesResponse = { prerequisites, ready: readiness(prerequisites) };
      return json(res);
    })
    .add("POST", ROUTES.folderAccess.path, async () => {
      const res: FolderAccessResponse = { folderAccess: deps.folderAccess ? await deps.folderAccess.refresh() : [] };
      return json(res);
    })
    .add("GET", ROUTES.state.path, ({ req }) => {
      const agent = callingAgent(req);
      const state = deps.threads.snapshot();
      return json(agent !== undefined && deps.wall ? deps.wall.seen(agent, state) : state);
    })
    .add("GET", ROUTES.events.path, ({ req, url, server, cred }) => {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        throw new CcxError("bad_request", "websocket upgrade required");
      }
      const protocol = selectSubprotocol(req.headers.get("sec-websocket-protocol"));
      const agent = callingAgent(req);
      const data: WsData = {
        // Among what is still remembered may be threads of another agent that are gone by now.
        ...(agent === undefined ? { since: parseSince(url.searchParams.get(WS_SINCE_PARAM)) } : { agent }),
        ...(local ? {} : { remote: true }),
        ...(cred.kind === "device" ? { deviceId: cred.deviceId } : {}),
      };
      const ok = server.upgrade(req, { data, headers: protocol ? { "sec-websocket-protocol": protocol } : {} });
      if (!ok) throw new CcxError("bad_request", "websocket upgrade failed");
      return undefined;
    })
    .add("POST", ROUTES.createProject.path, async ({ req }) => {
      const input = await body(req, "CreateProjectRequest");
      if (!isAbsolute(input.repoPath)) throw new CcxError("bad_request", "repoPath must be absolute");
      const { created, ...res } = await deps.threads.createProject(input);
      return json(res, created ? 201 : 200);
    })
    .add("PATCH", ROUTES.updateProject.path, async ({ req }, { id }) => {
      const input = await body(req, "UpdateProjectRequest");
      if (!deps.threads.updateProject) throw notImplemented("project updates");
      return json({ project: deps.threads.updateProject(id as string, input) });
    })
    .add("DELETE", ROUTES.deleteProject.path, async ({ url }, { id }) => {
      const remove = deps.threads.deleteProject?.bind(deps.threads);
      if (!remove) throw notImplemented("project deletion");
      const force = parseForce(url);
      if (!deps.jobs) return json(await remove(id as string, { force }));
      // A job: answered here when it finishes within ~1 s, else 202 and it goes on (receipt: GET /v1/jobs/:id).
      const started = deps.jobs.start("project.delete", { projectId: id as string }, (onProgress) =>
        remove(id as string, { force, onProgress }),
      );
      const result = await settleWithin(started, deps.jobSyncMs ?? JOB_SYNC_MS);
      if (result) return json(result);
      const accepted: JobAccepted = { jobId: started.job.id, job: deps.jobs.get(started.job.id) };
      return json(accepted, 202);
    })
    .add("GET", ROUTES.getJob.path, (_ctx, { id }) => {
      if (!deps.jobs) throw notImplemented("jobs");
      return json(deps.jobs.get(id as string));
    })
    .add("POST", ROUTES.createThread.path, async ({ req }) => {
      const input = await body(req, "CreateThreadRequest");
      if ([input.projectId, input.repoPath, input.home].filter((v) => v !== undefined).length !== 1) {
        throw new CcxError("bad_request", "exactly one of projectId, repoPath or home is required");
      }
      if (input.repoPath !== undefined && !isAbsolute(input.repoPath)) {
        throw new CcxError("bad_request", "repoPath must be absolute");
      }
      const { reportBack, ...wanted } = input;
      const agent = callingAgent(req);
      if (agent !== undefined && deps.wall) Object.assign(wanted, deps.wall.started(agent, wanted));
      const origin = spawnOrigin(req);
      const report = reportsTo(origin, reportBack);
      const made = await deps.threads.createThread(wanted, origin);
      report?.(made.thread.id);
      return json(made, 201);
    })
    .add("POST", ROUTES.prompt.path, async ({ req }, { id }) => {
      const { reportBack, ...input } = await body(req, "PromptRequest");
      const { spawnedBy: caller } = spawnOrigin(req);
      if (caller !== undefined) {
        if (!deps.messages) throw notImplemented("messages between threads");
        return json(await deps.messages.send(caller, id as string, input.text, reportBack === true));
      }
      reportsTo({}, reportBack);
      const res: PromptResponse = (await deps.threads.sendPrompt(id as string, input)) ?? {
        ok: true,
        delivery: "submitted",
      };
      return json(res);
    })
    .add("POST", ROUTES.interruptThread.path, async (_ctx, { id }) => {
      await deps.threads.interruptThread(id as string);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("POST", ROUTES.viewAgent.path, async ({ req }, { id }) => {
      const { agentId } = await body(req, "ViewAgentRequest");
      await deps.threads.viewAgent(id as string, agentId);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("GET", ROUTES.agents.path, async () => {
      if (!deps.agents) throw notImplemented("the list of agents");
      const res: ListAgentsResponse = { agents: await deps.agents.refresh() };
      return json(res);
    })
    .add("GET", ROUTES.models.path, async ({ url }) => {
      const thread = url.searchParams.get(MODEL_PARAMS.threadId);
      const own = thread === null ? undefined : await deps.threads.agentModels?.(thread);
      const models = own ?? (await deps.models?.list());
      if (!models) throw notImplemented("the list of models");
      const res: ListModelsResponse = { models };
      return json(res);
    })
    .add("POST", ROUTES.setModel.path, async ({ req }, { id }) => {
      const { model: wanted, effort, confirm } = await body(req, "SetModelRequest");
      if (wanted === undefined && effort === undefined)
        throw new CcxError("bad_request", "model or effort is required");
      const own = { ...(wanted !== undefined ? { model: wanted } : {}), ...(effort !== undefined ? { effort } : {}) };
      if (await deps.threads.setAgentModel?.(id as string, own)) {
        const res: SetModelResponse = { applied: true };
        return json(res);
      }
      if (!deps.models) throw notImplemented("the list of models");
      const models = await deps.models.list();
      const choice: ModelChoice = confirm === undefined ? {} : { confirm };
      const row = models.findIndex((m) => m.id === wanted);
      if (wanted !== undefined) {
        if (row < 0) throw new CcxError("bad_request", `Claude Code offers no model "${wanted}"`);
        choice.model = { row: row + 1, label: models[row]?.name ?? wanted };
      }
      if (effort !== undefined) {
        const levels = (row < 0 ? models : models.slice(row, row + 1)).find((m) => m.efforts.includes(effort))?.efforts;
        if (!levels)
          throw new CcxError("bad_request", `no effort level "${effort}"${wanted ? ` for "${wanted}"` : ""}`);
        choice.effort = { level: effort, levels };
      }
      return json(await deps.threads.chooseModel(id as string, choice));
    })
    .add("POST", ROUTES.fork.path, async ({ req }, { id }) => {
      const input = await body(req, "ForkThreadRequest");
      if (input.branch !== undefined && input.worktree !== true) {
        throw new CcxError("bad_request", "branch requires worktree: true");
      }
      const { reportBack, ...wanted } = input;
      const origin = spawnOrigin(req);
      const report = reportsTo(origin, reportBack);
      const made = await deps.threads.forkThread(id as string, wanted, origin);
      report?.(made.thread.id);
      return json(made, 201);
    })
    .add("PATCH", ROUTES.updateThread.path, async ({ req }, { id }) => {
      const input = await body(req, "UpdateThreadRequest");
      return json({ thread: deps.threads.updateThread(id as string, input, updatedBy(req)) });
    })
    .add("GET", ROUTES.handoffPreview.path, async ({ req, url }, { id }) => {
      const res: HandoffPreview = await handoffs(req).preview(
        id as string,
        url.searchParams.get(HANDOFF_PARAMS.to) ?? "",
      );
      return json(res);
    })
    .add("POST", ROUTES.handoff.path, async ({ req }, { id }) => {
      const service = handoffs(req);
      const thread = await service.start(id as string, await body(req, "HandoffRequest"));
      const res: UpdateThreadResponse = { thread };
      return json(res);
    })
    .add("POST", ROUTES.undoHandoff.path, async ({ req }, { id }) => {
      const res: UpdateThreadResponse = { thread: await handoffs(req).undo(id as string) };
      return json(res);
    })
    .add("POST", ROUTES.openThread.path, async (_ctx, { id }) => {
      await deps.threads.openThread(id as string);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("POST", ROUTES.trustThread.path, async (_ctx, { id }) => {
      if (!deps.threads.trustThread) throw notImplemented("trust");
      await deps.threads.trustThread(id as string);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("POST", ROUTES.adoptThread.path, async ({ req, url }, { id }) => {
      if (!deps.threads.adoptThread) throw notImplemented("adopt");
      const input = await body(req, "AdoptRequest");
      await deps.threads.adoptThread(id as string, {
        force: parseForce(url),
        ...(input.confirm ? { confirm: input.confirm } : {}),
      });
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("GET", ROUTES.adoptCheck.path, async (_ctx, { id }) => {
      if (!deps.threads.checkAdopt) throw notImplemented("adopt check");
      return json(await deps.threads.checkAdopt(id as string));
    })
    .add("GET", ROUTES.outsideSessions.path, async () => {
      if (!deps.outsideSessions) throw notImplemented("outside-session integration");
      return json(await deps.outsideSessions.get());
    })
    .add("PUT", ROUTES.setOutsideSessions.path, async ({ req, cred }) => {
      if (!deps.outsideSessions) throw notImplemented("outside-session integration");
      if (!local || cred.kind !== "main") {
        throw new CcxError("forbidden", "only the Mac itself can change Claude Code's settings");
      }
      const input = await body(req, "OutsideSessionsRequest");
      return json(await deps.outsideSessions.set(input.enabled));
    })
    .add("GET", ROUTES.usage.path, async ({ url }) => {
      if (!deps.usage) throw notImplemented("usage");
      const range = url.searchParams.get("range") ?? "7d";
      if (!deps.usage.isRange(range)) throw new CcxError("bad_request", "range is 24h, 7d, 30d or 90d");
      const agent = url.searchParams.get("agent") ?? undefined;
      return json(deps.usage.summary(range, url.searchParams.get("refresh") === "true", agent));
    })
    .add("GET", ROUTES.usageLimits.path, async ({ url }) => {
      if (!deps.usage) throw notImplemented("usage");
      return json(await deps.usage.accounts(url.searchParams.get("refresh") === "true", local));
    })
    .add("GET", ROUTES.claudeSettings.path, async () => {
      if (!deps.claudeSettings) throw notImplemented("claude settings");
      return json(deps.claudeSettings.get());
    })
    .add("PUT", ROUTES.setClaudeSettings.path, async ({ req, cred }) => {
      if (!deps.claudeSettings) throw notImplemented("claude settings");
      if (!local || cred.kind !== "main") {
        throw new CcxError("forbidden", "only the Mac itself can change what Claude may do without asking");
      }
      return json(deps.claudeSettings.set(await body(req, "ClaudeLaunchSettings")));
    })
    .add("POST", ROUTES.takeoverThread.path, async ({ req }, { id }) => {
      if (!deps.takeover) throw notImplemented("take over");
      // Only the processes the user confirmed (pid + start time) may be ended.
      const input = await body(req, "TakeoverRequest");
      const { killedPids, thread } = await deps.takeover(id as string, input.processes);
      const res: TakeoverResponse = { ok: true, killedPids, thread };
      return json(res);
    })
    .add("GET", ROUTES.threadDeletePreview.path, async ({ url }, { id }) => {
      if (!deps.threads.previewDeleteThread) throw notImplemented("delete preview");
      return json(await deps.threads.previewDeleteThread(id as string, parseDeleteChoices(url)));
    })
    .add("GET", ROUTES.projectDeletePreview.path, async (_ctx, { id }) => {
      if (!deps.threads.previewDeleteProject) throw notImplemented("delete preview");
      return json(await deps.threads.previewDeleteProject(id as string));
    })
    .add("DELETE", ROUTES.deleteThread.path, async ({ req, url }, { id }) => {
      const input = await body(req, "DeleteThreadRequest");
      return json(await deps.threads.deleteThread(id as string, parseDeleteChoices(url, input)));
    })
    .add("GET", ROUTES.projectBranches.path, async ({ url }, { id }) => {
      if (!deps.threads.listProjectBranches) throw notImplemented("branches");
      return json(await deps.threads.listProjectBranches(id as string, parseBranchQuery(url)));
    })
    .add("GET", ROUTES.projectGroups.path, (_ctx, { id }) => {
      if (!deps.threads.listGroups) throw notImplemented("groups");
      return json(deps.threads.listGroups(id as string));
    })
    .add("POST", ROUTES.createGroup.path, async ({ req }, { id }) => {
      if (!deps.threads.createGroup) throw notImplemented("groups");
      const input = await body(req, "CreateGroupRequest");
      return json({ group: deps.threads.createGroup(id as string, input) }, 201);
    })
    .add("PATCH", ROUTES.updateGroup.path, async ({ req }, { id }) => {
      if (!deps.threads.updateGroup) throw notImplemented("groups");
      const input = await body(req, "UpdateGroupRequest");
      return json({ group: deps.threads.updateGroup(id as string, input) });
    })
    .add("DELETE", ROUTES.deleteGroup.path, (_ctx, { id }) => {
      if (!deps.threads.deleteGroup) throw notImplemented("groups");
      return json(deps.threads.deleteGroup(id as string));
    })
    .add("GET", ROUTES.projectWorktrees.path, async (_ctx, { id }) => {
      if (!deps.threads.listProjectWorktrees) throw notImplemented("worktrees");
      return json(await deps.threads.listProjectWorktrees(id as string));
    })
    .add("POST", ROUTES.renameBranch.path, async ({ req }, { id }) => {
      if (!deps.threads.renameBranch) throw notImplemented("rename branch");
      const input = await body(req, "RenameBranchRequest");
      return json({ thread: await deps.threads.renameBranch(id as string, input.name) });
    })
    .add("POST", ROUTES.moveWorktree.path, async ({ req }, { id }) => {
      if (!deps.threads.moveWorktree) throw notImplemented("move worktree");
      const input = await body(req, "MoveWorktreeRequest");
      return json(await deps.threads.moveWorktree(id as string, input.name));
    })
    .add("GET", ROUTES.sizeControl.path, (_ctx, { id }) => {
      if (!deps.sizeControl) throw notImplemented("terminal bridge");
      return json(deps.sizeControl.sizeControl(id as string));
    })
    .add("POST", ROUTES.giveSizeControl.path, async ({ req }, { id }) => {
      if (!deps.sizeControl) throw notImplemented("terminal bridge");
      const input = await body(req, "SizeControlRequest");
      return json(await deps.sizeControl.giveSizeControl(id as string, input.clientId));
    })
    .add("GET", ROUTES.history.path, async ({ url }, { id }) => {
      if (!deps.history) throw notImplemented("terminal history");
      return json(await deps.history.search(id as string, parseHistoryQuery(url)));
    })
    .add("GET", ROUTES.scrollPosition.path, async (_ctx, { id }) => {
      if (!deps.history) throw notImplemented("terminal history");
      return json(await deps.history.position(id as string));
    })
    .add("POST", ROUTES.scroll.path, async ({ req }, { id }) => {
      if (!deps.history) throw notImplemented("terminal history");
      return json(await deps.history.scroll(id as string, await body(req, "ScrollRequest")));
    })
    .add("GET", ROUTES.threadChanges.path, async (_ctx, { id }) => {
      if (!deps.changes) throw notImplemented("changed files");
      return json(await deps.changes.read(id as string));
    })
    .add("GET", ROUTES.threadFolder.path, async (_ctx, { id }) => {
      if (!deps.threadFolder) throw notImplemented("the terminal's folder");
      const folder = await deps.threadFolder(id as string);
      return json({ threadId: id as string, ...(folder ? { folder } : {}) } satisfies ThreadFolderResponse);
    })
    .add("GET", ROUTES.media.path, async ({ url }, { id }) => {
      if (!deps.transcripts) throw notImplemented("transcripts");
      return handleMediaRequest(deps.transcripts, id as string, new URLSearchParams(url.search));
    })
    .add("GET", ROUTES.transcript.path, async ({ req, url }, { id }) => {
      if (!deps.transcripts) throw notImplemented("transcripts");
      const page = await handleTranscriptRequest(deps.transcripts, id as string, new URLSearchParams(url.search));
      const { spawnedBy: reader } = spawnOrigin(req);
      if (reader !== undefined && url.search === "") deps.messages?.wasRead(reader, id as string);
      return json(page);
    })
    .add("GET", ROUTES.fsList.path, async ({ url }) => {
      if (!deps.files) throw notImplemented("files");
      const q = url.searchParams;
      return json(await deps.files.list(q.get(FS_PARAMS.path), q.get(FS_PARAMS.hidden) === "1"));
    })
    .add("GET", ROUTES.fsStat.path, async ({ url }) => {
      if (!deps.files) throw notImplemented("files");
      return json(await deps.files.stat(url.searchParams.get(FS_PARAMS.path)));
    })
    .add("GET", ROUTES.fsFile.path, async ({ req, url, server }) => {
      if (!deps.files) throw notImplemented("files");
      const q = url.searchParams;
      const download = q.get(FS_PARAMS.download) === "1";
      if (download) server.timeout?.(req, TRANSFER_IDLE_SECONDS);
      return deps.files.file(q.get(FS_PARAMS.path), req.headers.get("if-none-match"), download);
    })
    .add("POST", ROUTES.upload.path, async ({ req, url, server }) => {
      if (!deps.files) throw notImplemented("files");
      // Bun ends a request that is silent for 10 s; an upload over a slow relay pauses longer than that.
      server.timeout?.(req, TRANSFER_IDLE_SECONDS);
      const q = url.searchParams;
      const length = req.headers.get("content-length");
      const declared = length === null ? null : Number(length);
      return json(
        await deps.files.upload(
          q.get(UPLOAD_PARAMS.name),
          q.get(UPLOAD_PARAMS.threadId),
          req.body,
          declared !== null && Number.isFinite(declared) ? declared : null,
        ),
        201,
      );
    })
    .add("POST", ROUTES.decidePermission.path, async ({ req }, { id }) => {
      const input = await body(req, "PermissionDecisionRequest");
      if (!deps.permissions) throw notImplemented("permission decisions");
      return json({ permission: deps.permissions.decide(id as string, input, listener) });
    })
    .add("GET", ROUTES.lanes.path, ({ url }) => {
      const filter: { threadId?: string; projectId?: string } = {};
      for (const key of [LANE_PARAMS.threadId, LANE_PARAMS.projectId] as const) {
        const value = url.searchParams.get(key);
        if (value === null) continue;
        if (!PARAM_RE.test(value)) throw new CcxError("bad_request", `invalid ${key}`);
        filter[key] = value;
      }
      const res: ListLanesResponse = { lanes: deps.lanes?.list(filter) ?? [] };
      return json(res);
    })
    .add("POST", ROUTES.laneShell.path, async (_ctx, { id }) => {
      if (!deps.lanes) throw notImplemented("lanes");
      const laneId = checkLaneId(id as string);
      const { created } = await deps.lanes.openShell(laneId);
      const res: LaneShellResponse = { ok: true, laneId, tmuxWindow: laneId, created };
      return json(res);
    })
    // DECISIONS-2026-12-13 "PTY over Tailscale": both PTYs on both listeners (guards + token + whois above).
    .add("GET", ROUTES.pty.path, (ctx, { id }) => upgradePty(ctx, id as string))
    .add("GET", ROUTES.threadTerminals.path, (_ctx, { id }) => json(terminals().list(id as string)))
    .add("POST", ROUTES.createTerminal.path, async ({ req }, { id }) => {
      const input = await body(req, "CreateTerminalRequest");
      return json({ terminal: await terminals().create(id as string, input) }, 201);
    })
    .add("PATCH", ROUTES.updateTerminal.path, async ({ req }, { id }) => {
      const input = await body(req, "UpdateTerminalRequest");
      return json({ terminal: terminals().rename(id as string, input.title) });
    })
    .add("DELETE", ROUTES.deleteTerminal.path, async (_ctx, { id }) => json(await terminals().delete(id as string)))
    .add("GET", ROUTES.terminalPty.path, (ctx, { id }) => {
      terminals();
      return upgradePty(ctx, id as string);
    })
    .add("GET", ROUTES.lanePty.path, (ctx, { id }) => {
      if (!deps.lanes) throw notImplemented("lanes");
      return upgradePty(ctx, checkLaneId(id as string));
    });

  /** For the user only, also without a wall. */
  function handoffs(req: Request): NonNullable<HttpDeps["handoffs"]> {
    if (spawnOrigin(req).spawnedBy !== undefined || req.headers.has(AGENT_HEADER)) {
      throw new CcxError("forbidden", "Only the user hands a thread over to another agent. Ask them to do it.");
    }
    if (!deps.handoffs) throw notImplemented("handing a thread over");
    return deps.handoffs;
  }

  function terminals(): TerminalRoutes {
    if (!deps.terminals) throw notImplemented("child terminals");
    return deps.terminals;
  }

  function upgradePty({ req, url, server, cred }: Ctx, target: string): undefined {
    if (!deps.pty) throw notImplemented("terminal bridge");
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new CcxError("bad_request", "websocket upgrade required");
    }
    // A phone (Tailscale listener or a device token) watches by default: it never shrinks the Mac's terminal.
    const phone = !local || cred.kind === "device";
    const data: PtyWsData = {
      ...ptyUpgradeData(target, url, phone ? "viewer" : "primary"),
      ...(local ? {} : { remote: true }),
      ...(cred.kind === "device" ? { deviceId: cred.deviceId } : {}),
    };
    // The subprotocol is a credential carrier only on loopback (0002 D10); remote clients send the header.
    const protocol = local ? selectSubprotocol(req.headers.get("sec-websocket-protocol")) : undefined;
    const ok = server.upgrade(req, { data, headers: protocol ? { "sec-websocket-protocol": protocol } : {} });
    if (!ok) throw new CcxError("bad_request", "websocket upgrade failed");
    return undefined;
  }

  // Pairing administration: the Mac only (loopback listener, its own token; a device token gets 403).
  const pairing = (): PairingRoutes => {
    if (!deps.pairing) throw notImplemented("pairing");
    return deps.pairing;
  };
  const admin =
    (fn: (ctx: Ctx, params: Record<string, string>) => Promise<Response> | Response) =>
    (ctx: Ctx, params: Record<string, string>) => {
      if (ctx.cred.kind !== "main")
        throw new CcxError("forbidden", "only the Mac itself can manage pairing and devices");
      return fn(ctx, params);
    };
  if (local) {
    router
      .add(
        "POST",
        ROUTES.pairingOffer.path,
        admin(async () => json(await pairing().offer())),
      )
      .add(
        "DELETE",
        ROUTES.pairingCancel.path,
        admin(() => {
          pairing().cancel();
          const res: OkResponse = { ok: true };
          return json(res);
        }),
      )
      .add(
        "GET",
        ROUTES.pairingPending.path,
        admin(() => json({ claims: pairing().pending() })),
      )
      .add(
        "POST",
        ROUTES.pairingApprove.path,
        admin((_ctx, { id }) => json(pairing().approve(id as string))),
      )
      .add(
        "POST",
        ROUTES.pairingDeny.path,
        admin((_ctx, { id }) => json(pairing().deny(id as string))),
      )
      .add(
        "GET",
        ROUTES.devices.path,
        admin(() => json(pairing().devices())),
      )
      .add(
        "DELETE",
        ROUTES.revokeDevice.path,
        admin((_ctx, { id }) => {
          pairing().revoke(id as string);
          const res: OkResponse = { ok: true };
          return json(res);
        }),
      );
  }

  // The only routes without Authorization: a phone that has no token yet claims the pairing code, then polls.
  const open = new Router<Ctx>()
    .add("POST", ROUTES.pairingClaim.path, async ({ req, addr }) => {
      const input = await body(req, "PairingClaimRequest");
      const res = await pairing().claim(input, { address: addr, listener });
      return json(res, 202);
    })
    .add("POST", ROUTES.pairingPoll.path, async ({ req, addr }) => {
      const input = await body(req, "PairingPollRequest");
      const res = pairing().poll(input.pollToken, { address: addr, listener });
      // Its old key may have failed here again and again before it was paired anew.
      if (res.token !== undefined) authFailures?.clear(addr);
      return json(res);
    });

  // ADR 0002 D1/D14: hook ingest and the statusline relay exist on the loopback listener only.
  if (local) {
    router
      .add("POST", ROUTES.hooks.path, async ({ req, server }) => {
        const input = await validateBody(
          "HookIngestRequest",
          await readJson(req, Math.min(maxBody, HOOK_MAX_BODY_BYTES)),
        );
        const threadId = resolveHookThreadId(req, input.threadId);
        const wrapped: HookIngestRequest = { ...input, ...(threadId !== undefined ? { threadId } : {}) };
        return hookRoutes.wrapped(wrapped, req, server);
      })
      .add("POST", ROUTES.hookEvent.path, ({ req, server }, { event }) =>
        hookRoutes.hookEvent(req, event as string, server),
      )
      .add("POST", ROUTES.statusline.path, ({ req }) => hookRoutes.statusline(req));
  }

  return async function fetch(req: Request, server: Server<AnyWsData>): Promise<Response | undefined> {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return errorResponse(new CcxError("bad_request", "invalid url"));
    }
    // C6: DNS rebinding (Host) and cross-site requests / WS hijacking (Origin), before anything else.
    if (!hostAllowed(listener, url.hostname)) {
      return errorResponse(new CcxError("misdirected", "unexpected Host header"));
    }
    const origin = req.headers.get("origin");
    if (origin !== null && !originAllowed(origin, url.hostname)) {
      return errorResponse(new CcxError("forbidden", "cross-origin requests are not allowed"));
    }
    // C11: credentials never travel in URLs; refuse instead of silently ignoring.
    if (hasSecretQuery(url)) return errorResponse(new CcxError("bad_request", "credentials in the URL are refused"));
    const addr = local ? "" : (server.requestIP?.(req)?.address ?? "").replace(/^::ffff:/, "") || "unknown";
    // C15: only the user's own Tailscale devices reach the remote listener at all (fail closed).
    if (!local && deps.peerCheck) {
      const verdict = await deps.peerCheck(addr).catch((): PeerVerdict => "unavailable");
      if (verdict === "forbidden")
        return errorResponse(new CcxError("peer_forbidden", "this Tailscale peer is not allowed"));
      if (verdict === "unavailable") {
        return errorResponse(new CcxError("unavailable", "cannot verify the Tailscale peer"), { "retry-after": "5" });
      }
    }
    // Pairing claims: the phone has no token yet. Same Host/Origin/whois guards; rate-limited by the service.
    const openRoute = deps.pairing ? open.resolve(req.method, url.pathname) : undefined;
    if (openRoute?.kind === "match") {
      if (deps.ready && !deps.ready()) {
        return errorResponse(new CcxError("unavailable", "daemon is starting"), { "retry-after": "1" });
      }
      return run(openRoute.match, { req, url, server, cred: { kind: "none" }, addr });
    }
    // Auth gate for every other path (incl. unknown ones, the WS upgrades and hook ingest).
    if (authFailures?.blocked(addr)) {
      return errorResponse(new CcxError("rate_limited", "too many failed authentications"), { "retry-after": "600" });
    }
    const cred = authenticate(req);
    if (!cred) {
      authFailures?.fail(addr);
      return UNAUTHORIZED();
    }
    const route = router.resolve(req.method, url.pathname);
    if (route.kind === "not_found") return NOT_FOUND(url.pathname);
    if (route.kind === "method_not_allowed") {
      const err = new CcxError("bad_request", `method ${req.method} not allowed`);
      return errorResponse(err, { allow: route.allow.join(", ") }, 405);
    }
    if (deps.ready && !deps.ready() && url.pathname !== ROUTES.health.path) {
      return errorResponse(new CcxError("unavailable", "daemon is starting (recovery in progress)"), {
        "retry-after": "1",
      });
    }
    const refused = walled(req, url);
    if (refused) return refused;
    if (req.headers.get("upgrade") === null) server.timeout?.(req, WORK_SECONDS);
    const res = await run(route.match, { req, url, server, cred, addr });
    return res && !local ? compressed(req, res) : res;
  };

  /** The coding agent a request comes from; undefined: a person's. */
  function callingAgent(req: Request): string | undefined {
    const agent = req.headers.get(AGENT_HEADER);
    if (agent !== null && PARAM_RE.test(agent)) return agent;
    const caller = req.headers.get(THREAD_ID_HEADER);
    return caller !== null && PARAM_RE.test(caller) ? deps.wall?.agentOf(caller) : undefined;
  }

  /** Hooks name their thread too; their events are sorted out by whose they are (hooks/ingest.ts). */
  function walled(req: Request, url: URL): Response | undefined {
    if (!deps.wall?.concerns(url)) return undefined;
    const agent = callingAgent(req);
    if (agent === undefined) return undefined;
    try {
      deps.wall.check(agent, url);
      return undefined;
    } catch (err) {
      return errorResponse(toCcxError(err));
    }
  }

  async function run(match: Match<Ctx>, ctx: Ctx): Promise<Response | undefined> {
    try {
      return await match.handler(ctx, match.params);
    } catch (err) {
      const e = toCcxError(err);
      if (e.code === "internal") {
        deps.log?.(`${ctx.req.method} ${ctx.url.pathname} failed`, err);
        // A CcxError thrown on purpose says what failed (git's or tmux's words); any other error stays hidden.
        const told = err instanceof CcxError && ctx.cred.kind !== "none";
        return errorResponse(new CcxError("internal", told ? e.message.slice(0, 500) : "internal error"));
      }
      return errorResponse(e);
    }
  }

  /**
   * The Mac's own token (Authorization header; on loopback also the WS bearer subprotocol, 0002 D10), else a paired
   * device's token (pairing/service.ts). Never from the query string.
   */
  function authenticate(req: Request): Credential | undefined {
    const presented =
      bearerFromHeader(req.headers.get("authorization")) ??
      (local && req.headers.get("upgrade")?.toLowerCase() === "websocket"
        ? bearerFromWsProtocol(req.headers.get("sec-websocket-protocol"))
        : undefined);
    if (presented === undefined) return undefined;
    const token = typeof deps.token === "function" ? deps.token() : deps.token;
    if (token.length > 0 && constantTimeEqual(presented, token)) return { kind: "main" };
    const deviceId = deps.pairing?.authenticate(presented);
    return deviceId ? { kind: "device", deviceId } : undefined;
  }
}
