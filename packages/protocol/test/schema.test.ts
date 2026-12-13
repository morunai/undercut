import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { EVENT_TYPES, type Event } from "../src";
import * as fx from "./fixtures";

const SCHEMA_DIR = join(import.meta.dir, "..", "schema");
const files = readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".schema.json"));
const schemas = Object.fromEntries(
  await Promise.all(files.map(async (f) => [f, await Bun.file(join(SCHEMA_DIR, f)).json()] as const)),
);

const ajv = new Ajv2020({ allErrors: true, strict: true });
for (const [file, schema] of Object.entries(schemas)) ajv.addSchema(schema, file);
const validate = (ref: string, data: unknown) => {
  const fn = ajv.getSchema(ref);
  if (!fn) throw new Error(`no schema ${ref}`);
  return fn(data) as boolean;
};

function walkObjects(node: unknown, path: string, out: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((n, i) => {
      walkObjects(n, `${path}/${i}`, out);
    });
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  if (obj.type === "object" && obj.properties && obj.additionalProperties !== false) out.push(path);
  for (const [k, v] of Object.entries(obj)) walkObjects(v, `${path}/${k}`, out);
}

describe("schema files", () => {
  test("all are draft 2020-12 with a title and compile", () => {
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const [file, schema] of Object.entries(schemas)) {
      expect(schema.$schema, file).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(typeof schema.title, file).toBe("string");
      expect(ajv.getSchema(file), file).toBeDefined();
    }
  });

  test("every object with properties is closed (additionalProperties: false)", () => {
    const open: string[] = [];
    for (const [file, schema] of Object.entries(schemas)) walkObjects(schema, file, open);
    expect(open).toEqual([]);
  });
});

describe("entities", () => {
  test.each([
    ["project.schema.json", fx.project],
    ["thread.schema.json", fx.thread],
    ["thread.schema.json", fx.fork],
    ["session.schema.json", fx.session],
    ["agent.schema.json", fx.agent],
    ["statusline.schema.json", fx.statusline],
    ["permission-request.schema.json", fx.permission],
    ["state.schema.json", fx.state],
  ] as const)("%s accepts fixture", (ref, data) => {
    expect(validate(ref, data)).toBe(true);
  });

  test("rejects unknown enum values and extra fields", () => {
    expect(validate("thread.schema.json", { ...fx.thread, status: "sleeping" })).toBe(false);
    expect(validate("agent.schema.json", { ...fx.agent, status: "zombie" })).toBe(false);
    expect(validate("project.schema.json", { ...fx.project, extra: 1 })).toBe(false);
  });
});

describe("events", () => {
  const events: Event[] = [
    { type: "project.created", seq: 1, ts: 1, payload: { project: fx.project } },
    { type: "thread.created", seq: 2, ts: 2, threadId: fx.thread.id, payload: { thread: fx.thread } },
    { type: "thread.updated", seq: 3, ts: 3, threadId: fx.thread.id, payload: { thread: fx.thread } },
    { type: "thread.deleted", seq: 4, ts: 4, threadId: fx.thread.id, payload: { threadId: fx.thread.id } },
    {
      type: "thread.status",
      seq: 5,
      ts: 5,
      threadId: fx.thread.id,
      payload: { threadId: fx.thread.id, status: "working", previousStatus: "idle" },
    },
    { type: "session.started", seq: 6, ts: 6, threadId: fx.thread.id, payload: { session: fx.session } },
    { type: "agent.started", seq: 7, ts: 7, threadId: fx.thread.id, payload: { agent: fx.agent } },
    { type: "agent.ended", seq: 8, ts: 8, threadId: fx.thread.id, payload: { agent: fx.agent } },
    { type: "statusline", seq: 9, ts: 9, threadId: fx.thread.id, payload: { statusline: fx.statusline } },
    { type: "permission.requested", seq: 10, ts: 10, payload: { permission: fx.permission } },
    { type: "permission.resolved", seq: 11, ts: 11, payload: { permission: fx.permission } },
    { type: "snapshot", seq: 12, ts: 12, payload: { state: fx.state } },
  ];

  test("EVENT_TYPES covers the SPEC event set", () => {
    expect([...EVENT_TYPES].sort() as string[]).toEqual(
      [
        "agent.ended",
        "agent.started",
        "permission.requested",
        "permission.resolved",
        "project.created",
        "project.updated",
        "session.started",
        "snapshot",
        "statusline",
        "thread.created",
        "thread.deleted",
        "thread.status",
        "thread.updated",
      ].sort(),
    );
  });

  test.each(events.map((e) => [e.type, e] as const))("%s validates against Event", (_, event) => {
    expect(validate("event.schema.json", event)).toBe(true);
  });

  test("payload must match its discriminator", () => {
    expect(
      validate("event.schema.json", { type: "thread.deleted", seq: 1, ts: 1, payload: { thread: fx.thread } }),
    ).toBe(false);
    expect(validate("event.schema.json", { type: "nope", seq: 1, ts: 1, payload: {} })).toBe(false);
  });
});

describe("api bodies", () => {
  const def = (name: string) => `api.schema.json#/$defs/${name}`;

  test("accepts well-formed bodies", () => {
    expect(validate(def("CreateThreadRequest"), { repoPath: "/r", title: "x", kind: "issue" })).toBe(true);
    expect(validate(def("CreateThreadResponse"), { project: fx.project, thread: fx.thread })).toBe(true);
    expect(validate(def("PromptRequest"), { text: "hi" })).toBe(true);
    expect(validate(def("ForkThreadRequest"), { worktree: true, branch: "b" })).toBe(true);
    expect(validate(def("ForkThreadResponse"), { thread: fx.fork })).toBe(true);
    expect(
      validate(def("DeleteThreadResponse"), {
        threadId: "t",
        windowKilled: true,
        worktreeRemoved: false,
        branchDeleted: false,
      }),
    ).toBe(true);
    expect(validate(def("PermissionDecisionRequest"), { decision: "deny", reason: "no" })).toBe(true);
    expect(validate(def("PermissionDecisionResponse"), { permission: fx.permission })).toBe(true);
    expect(validate(def("HookIngestRequest"), { hookEvent: "SessionStart", threadId: "t", payload: {} })).toBe(true);
    expect(validate(def("HookIngestResponse"), { ok: true, decision: "allow" })).toBe(true);
    expect(validate(def("ErrorResponse"), { error: { code: "branch_unmerged", message: "m" } })).toBe(true);
    expect(validate(def("HealthResponse"), { ok: true, version: "0", pid: 1, startedAt: 1 })).toBe(true);
  });

  test("rejects malformed bodies", () => {
    expect(validate(def("CreateThreadRequest"), { kind: "fork" })).toBe(false);
    expect(validate(def("PromptRequest"), {})).toBe(false);
    expect(validate(def("PermissionDecisionRequest"), { decision: "maybe" })).toBe(false);
    expect(validate(def("HookIngestRequest"), { hookEvent: "Bogus", payload: {} })).toBe(false);
  });
});
