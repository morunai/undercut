import type {
  AdoptRequest,
  ClaudeLaunchSettings,
  CreateGroupRequest,
  CreateProjectRequest,
  CreateTerminalRequest,
  CreateThreadRequest,
  DeleteThreadRequest,
  ForkThreadRequest,
  HandoffRequest,
  HookIngestRequest,
  MoveWorktreeRequest,
  OutsideSessionsRequest,
  PairingClaimRequest,
  PairingPollRequest,
  PermissionDecisionRequest,
  PromptRequest,
  RenameBranchRequest,
  ScrollRequest,
  SetModelRequest,
  SizeControlRequest,
  TakeoverRequest,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UpdateTerminalRequest,
  UpdateThreadRequest,
  ViewAgentRequest,
} from "@ccx/protocol";
import { SCHEMAS } from "@ccx/protocol";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";
import { CcxError } from "../errors";

/**
 * Request bodies are validated with ajv against the protocol's own JSON Schema files, so the server
 * can never drift from packages/protocol (the schemas are the source of truth for TS and Swift too).
 * Hand-written validators would duplicate every field and silently go stale on the next schema edit.
 */
export interface RequestBodies {
  CreateProjectRequest: CreateProjectRequest;
  CreateThreadRequest: CreateThreadRequest;
  UpdateProjectRequest: UpdateProjectRequest;
  UpdateThreadRequest: UpdateThreadRequest;
  PromptRequest: PromptRequest;
  SetModelRequest: SetModelRequest;
  ViewAgentRequest: ViewAgentRequest;
  ForkThreadRequest: ForkThreadRequest;
  HandoffRequest: HandoffRequest;
  PermissionDecisionRequest: PermissionDecisionRequest;
  HookIngestRequest: HookIngestRequest;
  TakeoverRequest: TakeoverRequest;
  PairingClaimRequest: PairingClaimRequest;
  PairingPollRequest: PairingPollRequest;
  AdoptRequest: AdoptRequest;
  ClaudeLaunchSettings: ClaudeLaunchSettings;
  OutsideSessionsRequest: OutsideSessionsRequest;
  SizeControlRequest: SizeControlRequest;
  ScrollRequest: ScrollRequest;
  DeleteThreadRequest: DeleteThreadRequest;
  RenameBranchRequest: RenameBranchRequest;
  MoveWorktreeRequest: MoveWorktreeRequest;
  CreateGroupRequest: CreateGroupRequest;
  UpdateGroupRequest: UpdateGroupRequest;
  CreateTerminalRequest: CreateTerminalRequest;
  UpdateTerminalRequest: UpdateTerminalRequest;
}
export type RequestBodyName = keyof RequestBodies;

let ajv: Ajv2020 | undefined;
const compiled = new Map<RequestBodyName, ValidateFunction>();

function getAjv(): Ajv2020 {
  if (ajv) return ajv;
  const instance = new Ajv2020({ allErrors: true, strict: true });
  // Embedded (not read from disk): the self-contained binary has no packages/protocol/schema.
  for (const [file, schema] of Object.entries(SCHEMAS)) instance.addSchema(structuredClone(schema), file);
  ajv = instance;
  return instance;
}

function validator(name: RequestBodyName): ValidateFunction {
  let fn = compiled.get(name);
  if (!fn) {
    fn = getAjv().getSchema(`api.schema.json#/$defs/${name}`);
    if (!fn) throw new Error(`protocol schema has no $defs/${name}`);
    compiled.set(name, fn);
  }
  return fn;
}

function describe(errors: readonly ErrorObject[] | null | undefined): string {
  if (!errors?.length) return "invalid body";
  return errors
    .slice(0, 5)
    .map((e) => {
      const where = e.instancePath || "body";
      if (e.keyword === "additionalProperties") {
        return `${where}: unknown property "${String((e.params as { additionalProperty?: string }).additionalProperty)}"`;
      }
      return `${where} ${e.message ?? "is invalid"}`;
    })
    .join("; ");
}

/** Validate an already-parsed JSON value; throws CcxError("bad_request") with a short reason. */
export function validateBody<N extends RequestBodyName>(name: N, value: unknown): RequestBodies[N] {
  const fn = validator(name);
  if (!fn(value)) throw new CcxError("bad_request", `${name}: ${describe(fn.errors)}`);
  return value as RequestBodies[N];
}

/** Compile every request validator now (fail fast at start-up rather than on the first request). */
export function warmValidators(): void {
  for (const name of [
    "CreateProjectRequest",
    "CreateThreadRequest",
    "UpdateThreadRequest",
    "PromptRequest",
    "SetModelRequest",
    "ViewAgentRequest",
    "ForkThreadRequest",
    "PermissionDecisionRequest",
    "HookIngestRequest",
    "TakeoverRequest",
    "PairingClaimRequest",
    "PairingPollRequest",
    "AdoptRequest",
    "ClaudeLaunchSettings",
    "OutsideSessionsRequest",
    "SizeControlRequest",
    "ScrollRequest",
    "DeleteThreadRequest",
    "RenameBranchRequest",
    "MoveWorktreeRequest",
  ] as const) {
    validator(name);
  }
}

/** Default request body cap. Hook payloads (tool inputs) can be large; anything above is refused. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The body's bytes, at most `maxBytes`: stops reading (and cancels the stream) as soon as more arrive, so a chunked
 * body with no Content-Length cannot make the daemon buffer up to the listener's own limit (50 MB, for uploads).
 */
export async function readCapped(
  req: Request,
  maxBytes: number,
  tooLarge: () => CcxError = () => new CcxError("bad_request", `body exceeds ${maxBytes} bytes`),
): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  // The server hands over no more than the declared length; without a stream it costs a quarter.
  if (declared > 0) return new Uint8Array(await req.arrayBuffer());
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Read a JSON body with a size cap. Empty bodies count as `{}` so routes whose fields are all
 * optional (fork) can be called without a body. Throws CcxError("bad_request").
 */
export async function readJson(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  const contentType = req.headers.get("content-type");
  if (contentType && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)) {
    throw new CcxError("bad_request", "content-type must be application/json");
  }
  const buf = await readCapped(req, maxBytes);
  if (buf.byteLength === 0) return {};
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CcxError("bad_request", "body is not valid JSON");
  }
}
