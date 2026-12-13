/**
 * Route handlers for the hook endpoints (ADR 0002 D14), exported for the server router to mount:
 *
 *   POST /v1/hooks/:event   raw hook stdin + HOOK_HEADERS → 204, or for PermissionRequest 200 with the
 *                           PermissionHookOutput JSON the hook prints verbatim (long-poll ≤ 580 s)
 *   POST /v1/statusline     raw statusline stdin + HOOK_HEADERS → 204
 *   POST /v1/hooks          HookIngestRequest (already schema-validated by the server) → HookIngestResponse
 *
 * Auth is the server's job (it runs before routing). These handlers enforce the event allowlist (404),
 * the 2 MiB body cap (413), JSON-object bodies (400), header shapes, and pass the request's abort
 * signal so a PermissionRequest whose hook disconnects (terminal No/Esc) is cancelled (D16).
 */
import {
  HOOK_HEADERS,
  type HookEventName,
  type HookIngestRequest,
  type HookIngestResponse,
  NO_PERMISSION_DECISION,
} from "@ccx/protocol";
import { CcxError, toCcxError } from "../errors";
import type { Clock, HookIngest } from "../interfaces";
import { isHookEventName, isPlainObject, TMUX_PANE_RE } from "./payload";

/** 0002 D14 body cap for hook and statusline ingest. */
export const HOOK_MAX_BODY_BYTES = 2 * 1024 * 1024;

const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Bun's `server.timeout(req, seconds)`: 0 disables the idle timeout (default 10 s) for the long-poll. */
export interface RequestTimeoutControl {
  timeout(request: Request, seconds: number): void;
}

export interface HookRoutesOptions {
  hooks: HookIngest;
  clock: Clock;
  maxBodyBytes?: number;
  log?: (message: string, err?: unknown) => void;
}

export interface HookRoutes {
  /** POST /v1/hooks/:event. */
  hookEvent(req: Request, event: string, server?: RequestTimeoutControl): Promise<Response>;
  /** POST /v1/statusline (same as POST /v1/hooks/Statusline). */
  statusline(req: Request): Promise<Response>;
  /** POST /v1/hooks with a validated body; threadId may be absent (unmanaged sessions). */
  wrapped(body: HookIngestRequest, req: Request, server?: RequestTimeoutControl): Promise<Response>;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function errorJson(err: CcxError): Response {
  return json(err.toResponse(), err.status);
}

async function readObject(req: Request, max: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw new CcxError("payload_too_large", "hook body too large");
  const type = req.headers.get("content-type");
  if (type && !/^application\/json\b/i.test(type))
    throw new CcxError("bad_request", "content-type must be application/json");
  const buf = await req.arrayBuffer();
  if (buf.byteLength > max) throw new CcxError("payload_too_large", "hook body too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
  } catch {
    throw new CcxError("bad_request", "body must be JSON");
  }
  if (!isPlainObject(parsed)) throw new CcxError("bad_request", "body must be a JSON object");
  return parsed;
}

/** HOOK_HEADERS → HookIngestRequest fields (all optional; malformed values are rejected). */
export function hookHeaders(req: Request): Pick<HookIngestRequest, "threadId" | "tmuxPane" | "claudePid"> {
  const threadId = req.headers.get(HOOK_HEADERS.threadId) ?? undefined;
  const tmuxPane = req.headers.get(HOOK_HEADERS.tmuxPane) ?? undefined;
  const pidRaw = req.headers.get(HOOK_HEADERS.claudePid) ?? undefined;
  if (threadId !== undefined && !THREAD_ID_RE.test(threadId))
    throw new CcxError("bad_request", "invalid thread id header");
  if (tmuxPane !== undefined && !TMUX_PANE_RE.test(tmuxPane))
    throw new CcxError("bad_request", "invalid tmux pane header");
  let claudePid: number | undefined;
  if (pidRaw !== undefined) {
    if (!/^[0-9]{1,10}$/.test(pidRaw) || Number(pidRaw) < 2)
      throw new CcxError("bad_request", "invalid claude pid header");
    claudePid = Number(pidRaw);
  }
  return {
    ...(threadId !== undefined ? { threadId } : {}),
    ...(tmuxPane !== undefined ? { tmuxPane } : {}),
    ...(claudePid !== undefined ? { claudePid } : {}),
  };
}

export function createHookRoutes(opts: HookRoutesOptions): HookRoutes {
  const max = opts.maxBodyBytes ?? HOOK_MAX_BODY_BYTES;

  const run = async (
    request: HookIngestRequest,
    req: Request,
    server: RequestTimeoutControl | undefined,
  ): Promise<HookIngestResponse> => {
    if (request.hookEvent === "PermissionRequest") server?.timeout(req, 0); // long-poll up to 580 s
    return opts.hooks.ingest(request, { receivedAt: opts.clock.now(), signal: req.signal });
  };

  const raw = async (req: Request, event: HookEventName, server?: RequestTimeoutControl): Promise<Response> => {
    try {
      const payload = await readObject(req, max);
      const res = await run({ hookEvent: event, payload, ...hookHeaders(req) }, req, server);
      if (event === "PermissionRequest") return json(res.hookOutput ?? NO_PERMISSION_DECISION);
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (err) {
      const e = toCcxError(err);
      if (e.code === "internal") opts.log?.(`hook ${event} failed`, err);
      return errorJson(e.code === "internal" ? new CcxError("internal", "internal error") : e);
    }
  };

  return {
    hookEvent(req, event, server) {
      if (!isHookEventName(event)) return Promise.resolve(errorJson(new CcxError("not_found", "unknown hook event")));
      return raw(req, event, server);
    },
    statusline(req) {
      return raw(req, "Statusline");
    },
    async wrapped(body, req, server) {
      try {
        return json(await run(body, req, server));
      } catch (err) {
        const e = toCcxError(err);
        if (e.code === "internal") opts.log?.(`hook ${body.hookEvent} failed`, err);
        return errorJson(e.code === "internal" ? new CcxError("internal", "internal error") : e);
      }
    },
  };
}
