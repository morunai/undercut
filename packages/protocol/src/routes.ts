import type {
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteThreadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  HealthResponse,
  HookIngestRequest,
  HookIngestResponse,
  OkResponse,
  PermissionDecisionRequest,
  PermissionDecisionResponse,
  PromptRequest,
  StateSnapshot,
  UpdateThreadRequest,
  UpdateThreadResponse,
} from "./generated/types";

/** Default daemon port (overridable with CCX_PORT). */
export const DEFAULT_PORT = 47800;

/** Every route (HTTP and WS upgrade) requires `Authorization: Bearer <token>`. */
export const AUTH_SCHEME = "Bearer";

/**
 * Clients that cannot set headers on a WebSocket upgrade (browsers/webviews) may instead offer the
 * subprotocol `${WS_BEARER_PROTOCOL_PREFIX}<token>`. Tokens are never accepted in query strings.
 */
export const WS_BEARER_PROTOCOL_PREFIX = "ccx.bearer.";

/** WS /v1/events query parameter: replay events with seq > since (else a fresh `snapshot` is sent first). */
export const WS_SINCE_PARAM = "since";

/** DELETE /v1/threads/:id query parameter: delete even if the branch is unmerged. */
export const DELETE_FORCE_PARAM = "force";

/**
 * SPEC §4.7 routes plus health, hook ingest, project registration (CLI `ccx project add`),
 * thread updates (MCP `rename_thread` / `set_status_note`) and open (lazy resume). `:id` is a path parameter.
 */
export const ROUTES = {
  health: { method: "GET", path: "/v1/health" },
  state: { method: "GET", path: "/v1/state" },
  events: { method: "GET", path: "/v1/events" },
  createProject: { method: "POST", path: "/v1/projects" },
  createThread: { method: "POST", path: "/v1/threads" },
  updateThread: { method: "PATCH", path: "/v1/threads/:id" },
  openThread: { method: "POST", path: "/v1/threads/:id/open" },
  prompt: { method: "POST", path: "/v1/threads/:id/prompt" },
  fork: { method: "POST", path: "/v1/threads/:id/fork" },
  deleteThread: { method: "DELETE", path: "/v1/threads/:id" },
  decidePermission: { method: "POST", path: "/v1/permissions/:id" },
  hooks: { method: "POST", path: "/v1/hooks" },
} as const satisfies Record<string, { method: "GET" | "POST" | "PATCH" | "DELETE"; path: `/v1/${string}` }>;

export type RouteName = keyof typeof ROUTES;

/** Request/response body types per route (`undefined` = no body). `events` is a WebSocket of `Event`. */
export interface RouteBodies {
  health: { request: undefined; response: HealthResponse };
  state: { request: undefined; response: StateSnapshot };
  events: { request: undefined; response: undefined };
  createProject: { request: CreateProjectRequest; response: CreateProjectResponse };
  createThread: { request: CreateThreadRequest; response: CreateThreadResponse };
  updateThread: { request: UpdateThreadRequest; response: UpdateThreadResponse };
  openThread: { request: undefined; response: OkResponse };
  prompt: { request: PromptRequest; response: OkResponse };
  fork: { request: ForkThreadRequest; response: ForkThreadResponse };
  deleteThread: { request: undefined; response: DeleteThreadResponse };
  decidePermission: { request: PermissionDecisionRequest; response: PermissionDecisionResponse };
  hooks: { request: HookIngestRequest; response: HookIngestResponse };
}

export type RouteRequest<R extends RouteName> = RouteBodies[R]["request"];
export type RouteResponse<R extends RouteName> = RouteBodies[R]["response"];

/** Fill `:id` (and any other `:param`) in a route path. Values are URI-encoded. */
export function routePath(route: RouteName, params: Record<string, string> = {}): string {
  return ROUTES[route].path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`missing route param :${key} for ${route}`);
    return encodeURIComponent(value);
  });
}
