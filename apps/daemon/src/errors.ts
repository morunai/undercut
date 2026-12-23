import type { ErrorCode, ErrorResponse } from "@ccx/protocol";

const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  peer_forbidden: 403,
  not_found: 404,
  conflict: 409,
  branch_unmerged: 409,
  worktree_dirty: 409,
  writers_unknown: 409,
  gone: 410,
  payload_too_large: 413,
  misdirected: 421,
  rate_limited: 429,
  not_implemented: 501,
  unavailable: 503,
  internal: 500,
};

/** The one error type modules throw on purpose; the server maps it to an ErrorResponse. */
export class CcxError extends Error {
  override readonly name = "CcxError";

  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toResponse(): ErrorResponse {
    return { error: { code: this.code, message: this.message } };
  }
}

/** Normalise anything thrown into a CcxError (unknown errors become `internal`). */
export function toCcxError(err: unknown): CcxError {
  if (err instanceof CcxError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new CcxError("internal", message, { cause: err });
}

/** Marker for M2 modules owned by other work streams, and TODO(M0) stubs. */
export function notImplemented(what: string): CcxError {
  return new CcxError("not_implemented", `${what} is not implemented yet`);
}
