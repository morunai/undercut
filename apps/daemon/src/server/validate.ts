import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CreateProjectRequest,
  CreateThreadRequest,
  ForkThreadRequest,
  HookIngestRequest,
  PermissionDecisionRequest,
  PromptRequest,
  UpdateProjectRequest,
  UpdateThreadRequest,
} from "@ccx/protocol";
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
  ForkThreadRequest: ForkThreadRequest;
  PermissionDecisionRequest: PermissionDecisionRequest;
  HookIngestRequest: HookIngestRequest;
}
export type RequestBodyName = keyof RequestBodies;

let ajv: Ajv2020 | undefined;
const compiled = new Map<RequestBodyName, ValidateFunction>();

function schemaDir(): string {
  return dirname(Bun.resolveSync("@ccx/protocol/schema/api.schema.json", import.meta.dir));
}

function getAjv(): Ajv2020 {
  if (ajv) return ajv;
  const instance = new Ajv2020({ allErrors: true, strict: true });
  const dir = schemaDir();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".schema.json"))) {
    instance.addSchema(JSON.parse(readFileSync(join(dir, file), "utf8")), file);
  }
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
    "ForkThreadRequest",
    "PermissionDecisionRequest",
    "HookIngestRequest",
  ] as const) {
    validator(name);
  }
}

/** Default request body cap. Hook payloads (tool inputs) can be large; anything above is refused. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Read a JSON body with a size cap. Empty bodies count as `{}` so routes whose fields are all
 * optional (fork) can be called without a body. Throws CcxError("bad_request").
 */
export async function readJson(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new CcxError("bad_request", `body exceeds ${maxBytes} bytes`);
  }
  const contentType = req.headers.get("content-type");
  if (contentType && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)) {
    throw new CcxError("bad_request", "content-type must be application/json");
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new CcxError("bad_request", `body exceeds ${maxBytes} bytes`);
  if (buf.byteLength === 0) return {};
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CcxError("bad_request", "body is not valid JSON");
  }
}
