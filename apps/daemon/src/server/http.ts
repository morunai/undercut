import { isAbsolute } from "node:path";
import {
  DELETE_FORCE_PARAM,
  type ErrorResponse,
  type HealthResponse,
  type HookEventName,
  type HookIngestRequest,
  type HookIngestResponse,
  type OkResponse,
  ROUTES,
  WS_SINCE_PARAM,
} from "@ccx/protocol";
import type { Server } from "bun";
import { CcxError, notImplemented, toCcxError } from "../errors";
import type { HookIngest, PermissionBroker, ThreadService } from "../interfaces";
import { isAuthorized } from "./auth";
import { PARAM_RE, Router } from "./router";
import { DEFAULT_MAX_BODY_BYTES, readJson, validateBody } from "./validate";
import { parseSince, selectSubprotocol, type WsData } from "./ws";

/**
 * Header carrying CCX_THREAD_ID for hook ingest. Hook scripts can post the raw hook stdin to
 * POST /v1/hooks/<HookEventName> with this header instead of wrapping it in a HookIngestRequest.
 */
export const THREAD_ID_HEADER = "x-ccx-thread-id";

/** Statusline relay shortcut: raw statusline JSON, same as POST /v1/hooks/Statusline. */
export const STATUSLINE_PATH = "/v1/statusline";

/** Keyed by every HookEventName, so adding one to the protocol fails typecheck until listed here. */
const HOOK_EVENTS = {
  SessionStart: true,
  UserPromptSubmit: true,
  Notification: true,
  Stop: true,
  PreToolUse: true,
  PostToolUse: true,
  SubagentStop: true,
  PermissionRequest: true,
  Statusline: true,
} as const satisfies Record<HookEventName, true>;

const isHookEvent = (name: string): name is HookEventName => Object.hasOwn(HOOK_EVENTS, name);

export interface HttpDeps {
  token: string;
  threads: ThreadService;
  /** TODO(M0): concrete hook semantics. Absent → hooks are validated and acknowledged only. */
  hooks?: HookIngest;
  /** TODO(M0): permission flow. Absent → POST /v1/permissions/:id answers 501. */
  permissions?: PermissionBroker;
  health: { version: string; startedAt: number };
  maxBodyBytes?: number;
  /** Never receives the token or request headers. */
  log?: (message: string, err?: unknown) => void;
}

interface Ctx {
  req: Request;
  url: URL;
  server: Server<WsData>;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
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

/** Thread id for hook ingest: header and body must agree; at least one is required. */
function resolveHookThreadId(req: Request, bodyThreadId: string | undefined): string {
  const header = req.headers.get(THREAD_ID_HEADER) ?? undefined;
  if (header !== undefined && !PARAM_RE.test(header)) throw new CcxError("bad_request", "invalid thread id header");
  if (bodyThreadId !== undefined && !PARAM_RE.test(bodyThreadId)) throw new CcxError("bad_request", "invalid threadId");
  if (header !== undefined && bodyThreadId !== undefined && header !== bodyThreadId) {
    throw new CcxError("bad_request", "threadId in header and body differ");
  }
  const threadId = bodyThreadId ?? header;
  // TODO(M0): sessions started outside ccx have no CCX_THREAD_ID (SPEC §0.4); once SessionStart
  // semantics land, ingest them without a thread instead of rejecting.
  if (threadId === undefined) {
    throw new CcxError("bad_request", `threadId is required (body field or ${THREAD_ID_HEADER} header)`);
  }
  return threadId;
}

/** Build the request handler shared by every bound address. Auth runs before routing. */
export function createFetchHandler(deps: HttpDeps) {
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const body = async <N extends Parameters<typeof validateBody>[0]>(req: Request, name: N) =>
    validateBody(name, await readJson(req, maxBody));

  const ingest = async (req: HookIngestRequest): Promise<Response> => {
    const res: HookIngestResponse = deps.hooks ? await deps.hooks.ingest(req) : { ok: true };
    return json(res);
  };

  const router = new Router<Ctx>()
    .add("GET", ROUTES.health.path, () => {
      const res: HealthResponse = {
        ok: true,
        version: deps.health.version,
        pid: process.pid,
        startedAt: deps.health.startedAt,
      };
      return json(res);
    })
    .add("GET", ROUTES.state.path, () => json(deps.threads.snapshot()))
    .add("GET", ROUTES.events.path, ({ req, url, server }) => {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        throw new CcxError("bad_request", "websocket upgrade required");
      }
      const protocol = selectSubprotocol(req.headers.get("sec-websocket-protocol"));
      const data: WsData = { since: parseSince(url.searchParams.get(WS_SINCE_PARAM)) };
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
    .add("POST", ROUTES.createThread.path, async ({ req }) => {
      const input = await body(req, "CreateThreadRequest");
      if ((input.projectId === undefined) === (input.repoPath === undefined)) {
        throw new CcxError("bad_request", "exactly one of projectId or repoPath is required");
      }
      if (input.repoPath !== undefined && !isAbsolute(input.repoPath)) {
        throw new CcxError("bad_request", "repoPath must be absolute");
      }
      return json(await deps.threads.createThread(input), 201);
    })
    .add("POST", ROUTES.prompt.path, async ({ req }, { id }) => {
      const input = await body(req, "PromptRequest");
      await deps.threads.sendPrompt(id as string, input);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("POST", ROUTES.fork.path, async ({ req }, { id }) => {
      const input = await body(req, "ForkThreadRequest");
      if (input.branch !== undefined && input.worktree !== true) {
        throw new CcxError("bad_request", "branch requires worktree: true");
      }
      return json(await deps.threads.forkThread(id as string, input), 201);
    })
    .add("PATCH", ROUTES.updateThread.path, async ({ req }, { id }) => {
      const input = await body(req, "UpdateThreadRequest");
      return json({ thread: deps.threads.updateThread(id as string, input) });
    })
    .add("POST", ROUTES.openThread.path, async (_ctx, { id }) => {
      await deps.threads.openThread(id as string);
      const res: OkResponse = { ok: true };
      return json(res);
    })
    .add("DELETE", ROUTES.deleteThread.path, async ({ url }, { id }) => {
      const force = parseForce(url);
      return json(await deps.threads.deleteThread(id as string, { force }));
    })
    .add("POST", ROUTES.decidePermission.path, async ({ req }, { id }) => {
      const input = await body(req, "PermissionDecisionRequest");
      if (!deps.permissions) throw notImplemented("permission decisions (TODO(M0))");
      return json({ permission: deps.permissions.decide(id as string, input) });
    })
    .add("POST", ROUTES.hooks.path, async ({ req }) => {
      const input = await body(req, "HookIngestRequest");
      return ingest({ ...input, threadId: resolveHookThreadId(req, input.threadId) });
    })
    .add("POST", `${ROUTES.hooks.path}/:event`, async ({ req }, { event }) => {
      if (!event || !isHookEvent(event)) throw new CcxError("not_found", `unknown hook ${event}`);
      return rawHook(req, event);
    })
    .add("POST", STATUSLINE_PATH, ({ req }) => rawHook(req, "Statusline"));

  /** Raw hook stdin (an object) → HookIngestRequest, validated by the same schema. */
  async function rawHook(req: Request, hookEvent: HookEventName): Promise<Response> {
    const payload = await readJson(req, maxBody);
    const threadId = resolveHookThreadId(req, undefined);
    return ingest(validateBody("HookIngestRequest", { hookEvent, threadId, payload }));
  }

  return async function fetch(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    // Auth gate first, for every path (incl. unknown ones, the WS upgrade and hook ingest).
    if (!isAuthorized(req, deps.token)) return UNAUTHORIZED();
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return errorResponse(new CcxError("bad_request", "invalid url"));
    }
    const route = router.resolve(req.method, url.pathname);
    if (route.kind === "not_found") return errorResponse(new CcxError("not_found", `no route ${url.pathname}`));
    if (route.kind === "method_not_allowed") {
      const err = new CcxError("bad_request", `method ${req.method} not allowed`);
      return errorResponse(err, { allow: route.allow.join(", ") }, 405);
    }
    try {
      return await route.match.handler({ req, url, server }, route.match.params);
    } catch (err) {
      const e = toCcxError(err);
      if (e.code === "internal") {
        deps.log?.(`${req.method} ${url.pathname} failed`, err);
        return errorResponse(new CcxError("internal", "internal error"));
      }
      return errorResponse(e);
    }
  };
}
