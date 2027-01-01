import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { canonicalJson, EVENT_TYPES, type Event, SCHEMAS, THREAD_ICON_KINDS, TRANSCRIPT_MESSAGE_KINDS } from "../src";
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
    expect(files.length).toBeGreaterThanOrEqual(10);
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
    ["project.schema.json", fx.workspace],
    ["project.schema.json#/$defs/ThreadGroup", fx.group],
    ["thread.schema.json#/$defs/AuxTerminal", fx.auxTerminal],
    ["thread.schema.json#/$defs/AuxTerminal", { ...fx.auxTerminal, command: undefined, ports: [], exited: true }],
    ["thread.schema.json", fx.workspaceThread],
    ["lane.schema.json", fx.lane],
    ["lane.schema.json", { ...fx.lane, threadId: undefined, dirty: undefined, base: undefined }],
    ["thread.schema.json", fx.thread],
    ["thread.schema.json", fx.fork],
    ["thread.schema.json", fx.unmanaged],
    ["session.schema.json", fx.session],
    ["session.schema.json", fx.forkSession],
    ["agent.schema.json", fx.agent],
    ["agent.schema.json", fx.shell],
    ["statusline.schema.json", fx.statusline],
    ["permission-request.schema.json", fx.permission],
    ["permission-request.schema.json", fx.deniedPermission],
    ["state.schema.json", fx.state],
    ["thread.schema.json", fx.codexThread],
    ["session.schema.json", fx.codexSession],
    ["statusline.schema.json", fx.codexStatusline],
    ["state.schema.json", fx.codexState],
  ] as const)("%s accepts fixture", (ref, data) => {
    expect(validate(ref, data)).toBe(true);
  });

  test("rejects unknown enum values and extra fields", () => {
    expect(validate("thread.schema.json", { ...fx.thread, status: "sleeping" })).toBe(false);
    expect(validate("agent.schema.json", { ...fx.agent, status: "zombie" })).toBe(false);
    expect(validate("project.schema.json", { ...fx.project, extra: 1 })).toBe(false);
    expect(validate("project.schema.json", { ...fx.project, kind: "monorepo" })).toBe(false);
    const { head: _h, ...noHead } = fx.lane;
    expect(validate("lane.schema.json", noHead)).toBe(false);
    expect(validate("permission-request.schema.json", { ...fx.permission, status: "decided" })).toBe(false);
    expect(validate("permission-request.schema.json", { ...fx.permission, inputDigest: "ABC" })).toBe(false);
    const { expiresAt: _, ...noExpiry } = fx.permission;
    expect(validate("permission-request.schema.json", noExpiry)).toBe(false);
  });

  test("status enums follow the accepted decisions (Q8, D20/D21)", () => {
    const enumOf = (file: string, def: string) => schemas[file].$defs[def].enum as string[];
    expect(enumOf("thread.schema.json", "ThreadStatus")).toEqual(
      expect.arrayContaining(["working", "needs_input", "idle", "exited", "dormant", "done", "failed"]),
    );
    expect(enumOf("agent.schema.json", "AgentStatus")).toEqual([
      "starting",
      "running",
      "done",
      "failed",
      "stopped",
      "interrupted",
    ]);
    expect(enumOf("permission-request.schema.json", "PermissionStatus")).toEqual([
      "pending",
      "allowed",
      "denied",
      "expired",
      "cancelled",
    ]);
  });
});

describe("agents and handoff", () => {
  const api = (name: string) => `api.schema.json#/$defs/${name}`;

  test("an agent, a state or a feature nobody knows yet is a valid value", () => {
    const { handoff } = fx.codexThread;
    const thread = { ...fx.codexThread, agent: "other", handoff: { ...handoff, to: "other", state: "paused" } };
    expect(validate("thread.schema.json", thread)).toBe(true);
    const agents = [{ id: "other", name: "Other", ready: true, features: ["flying"] }];
    expect(validate(api("ListAgentsResponse"), { agents })).toBe(true);
  });

  test("requests and the preview", () => {
    expect(validate(api("CreateThreadRequest"), { projectId: "p", agent: "codex" })).toBe(true);
    expect(validate(api("CreateThreadRequest"), { projectId: "p", agent: "" })).toBe(false);
    expect(validate(api("HandoffRequest"), { to: "codex", digest: "d" })).toBe(true);
    expect(validate(api("HandoffRequest"), { to: "codex", digest: "d", note: "tests first", stopWork: true })).toBe(
      true,
    );
    // Without the digest the user has seen no text.
    expect(validate(api("HandoffRequest"), { to: "codex" })).toBe(false);
    const preview = {
      threadId: fx.thread.id,
      from: "claude",
      to: "codex",
      recipient: "OpenAI",
      text: "[Undercut handoff from Claude Code]",
      digest: "d",
      removedSecrets: 0,
      warnings: [{ kind: "working", text: "Claude is still working." }],
    };
    expect(validate(api("HandoffPreview"), preview)).toBe(true);
  });
});

describe("transcript messages", () => {
  test("every kind has a fixture and validates", () => {
    expect(new Set(fx.messages.map((m) => m.kind))).toEqual(new Set(TRANSCRIPT_MESSAGE_KINDS));
    for (const m of fx.messages) expect(validate("transcript.schema.json", m), m.kind).toBe(true);
  });

  test("fields must match the kind", () => {
    expect(validate("transcript.schema.json", { kind: "user", uuid: "u", sessionId: "s", ts: 1 })).toBe(false);
    expect(
      validate("transcript.schema.json", { kind: "user", uuid: "u", sessionId: "s", ts: 1, text: "x", toolUseId: "t" }),
    ).toBe(false);
    expect(validate("transcript.schema.json", { kind: "nope", uuid: "u", sessionId: "s", ts: 1 })).toBe(false);
  });
});

describe("embedded schemas", () => {
  test("SCHEMAS lists every file in schema/ with the same content", () => {
    const dir = join(import.meta.dir, "..", "schema");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".schema.json"))
      .sort();
    expect(Object.keys(SCHEMAS).sort()).toEqual(files);
    for (const f of files) expect(SCHEMAS[f]).toEqual(JSON.parse(readFileSync(join(dir, f), "utf8")));
  });
});

describe("canonicalJson", () => {
  test("sorts keys at every depth and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: null, y: "x" }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":"x","z":null}]},"b":1}',
    );
    expect(canonicalJson("é\n")).toBe(JSON.stringify("é\n"));
  });
});

describe("events", () => {
  const events: Event[] = [
    { type: "project.created", seq: 1, ts: 1, payload: { project: fx.project } },
    { type: "project.deleted", seq: 1, ts: 1, payload: { projectId: fx.project.id } },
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
    {
      type: "thread.activity",
      seq: 5,
      ts: 5,
      threadId: fx.thread.id,
      payload: {
        threadId: fx.thread.id,
        activity: {
          threadId: fx.thread.id,
          state: "working",
          verb: "Ideating",
          glyph: "✶",
          elapsedSec: 17,
          startedAt: 1,
          tokens: 1500,
          tokensDirection: "down",
          text: "✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)",
          updatedAt: 5,
        },
      },
    },
    { type: "thread.activity", seq: 5, ts: 5, payload: { threadId: fx.thread.id } },
    {
      type: "thread.pullRequests",
      seq: 5,
      ts: 5,
      threadId: fx.thread.id,
      payload: {
        threadId: fx.thread.id,
        pullRequests: [
          {
            number: 12,
            title: "Add login",
            url: "https://github.com/acme/shop/pull/12",
            state: "open",
            checks: "running",
            repository: "acme/shop",
            branch: "feature/login",
          },
        ],
      },
    },
    { type: "thread.waits", seq: 5, ts: 5, threadId: fx.thread.id, payload: fx.waits },
    { type: "thread.waits", seq: 5, ts: 5, payload: { threadId: fx.thread.id, asked: [] } },
    { type: "session.started", seq: 6, ts: 6, threadId: fx.thread.id, payload: { session: fx.session } },
    { type: "session.updated", seq: 6, ts: 6, threadId: fx.fork.id, payload: { session: fx.forkSession } },
    { type: "agent.started", seq: 7, ts: 7, threadId: fx.thread.id, payload: { agent: fx.shell } },
    { type: "agent.updated", seq: 7, ts: 7, threadId: fx.thread.id, payload: { agent: fx.shell } },
    { type: "agent.ended", seq: 8, ts: 8, threadId: fx.thread.id, payload: { agent: fx.agent } },
    { type: "statusline", seq: 9, ts: 9, threadId: fx.thread.id, payload: { statusline: fx.statusline } },
    {
      type: "transcript.appended",
      seq: 9,
      ts: 9,
      threadId: fx.thread.id,
      payload: { threadId: fx.thread.id, sessionId: fx.session.id, messages: fx.messages },
    },
    { type: "permission.requested", seq: 10, ts: 10, payload: { permission: fx.permission } },
    { type: "permission.updated", seq: 10, ts: 10, payload: { permission: fx.permission } },
    { type: "permission.resolved", seq: 11, ts: 11, payload: { permission: fx.deniedPermission } },
    { type: "snapshot", seq: 12, ts: 12, payload: { state: fx.state } },
    {
      type: "pairing.requested",
      seq: 16,
      ts: 16,
      payload: {
        claim: {
          id: "pcl_0123456789abcdef",
          deviceName: "iPhone",
          status: "pending",
          createdAt: 16,
          expiresAt: 300_016,
          peer: { address: "100.70.1.2", local: false, login: "me@example.com", node: "iphone" },
        },
      },
    },
    {
      type: "pairing.resolved",
      seq: 17,
      ts: 17,
      payload: {
        claim: {
          id: "pcl_0123456789abcdef",
          deviceName: "iPhone",
          status: "approved",
          createdAt: 16,
          expiresAt: 300_016,
          peer: { address: "100.70.1.2", local: false },
          deviceId: "dev_01jx",
        },
        device: { id: "dev_01jx", name: "iPhone", createdAt: 17 },
      },
    },
    { type: "device.revoked", seq: 18, ts: 18, payload: { deviceId: "dev_01jx" } },
    {
      type: "recovery",
      seq: 19,
      ts: 19,
      payload: {
        recovery: {
          reason: "tmux_lost",
          at: 19,
          stopped: [{ threadId: fx.thread.id, title: "t", processes: ["shell", "claude"], wasWorking: true }],
          resumable: [{ threadId: fx.thread.id, title: "t", sessionId: fx.session.id, resumed: true }],
          windowsRecreated: 1,
          agentsInterrupted: 0,
        },
      },
    },
    { type: "lane.updated", seq: 13, ts: 13, threadId: fx.workspaceThread.id, payload: { lane: fx.lane } },
    { type: "lane.removed", seq: 14, ts: 14, payload: { laneId: fx.lane.id, projectId: fx.workspace.id } },
    {
      type: "lane.conflict",
      seq: 15,
      ts: 15,
      payload: { lane: fx.lane, threadIds: [fx.workspaceThread.id, "thr_01jother"] },
    },
    {
      type: "project.worktrees",
      seq: 20,
      ts: 20,
      payload: {
        projectId: "prj_01j",
        worktrees: [
          {
            projectId: "prj_01j",
            path: "/src/app-feature",
            branch: "feature",
            head: "a".repeat(40),
            dirty: false,
            ownedByCcx: false,
            threadIds: [],
          },
        ],
      },
    },
  ];

  events.push(
    { type: "group.created", seq: 21, ts: 21, payload: { group: fx.group } },
    { type: "group.updated", seq: 22, ts: 22, payload: { group: { ...fx.group, collapsed: true, order: 1 } } },
    { type: "group.deleted", seq: 23, ts: 23, payload: { groupId: fx.group.id, projectId: fx.project.id } },
    { type: "terminal.created", seq: 24, ts: 24, threadId: fx.thread.id, payload: { terminal: fx.auxTerminal } },
    { type: "terminal.updated", seq: 25, ts: 25, payload: { terminal: { ...fx.auxTerminal, ports: [] } } },
    { type: "terminal.deleted", seq: 26, ts: 26, payload: { terminalId: fx.auxTerminal.id, threadId: fx.thread.id } },
  );

  test("EVENT_TYPES covers the SPEC event set", () => {
    expect([...EVENT_TYPES].sort() as string[]).toEqual(
      [
        "agent.ended",
        "agent.started",
        "agent.updated",
        "device.revoked",
        "group.created",
        "group.deleted",
        "group.updated",
        "job.updated",
        "lane.conflict",
        "lane.removed",
        "lane.updated",
        "pairing.requested",
        "pairing.resolved",
        "permission.requested",
        "permission.resolved",
        "permission.updated",
        "project.created",
        "project.deleted",
        "project.updated",
        "project.worktrees",
        "recovery",
        "session.started",
        "session.updated",
        "snapshot",
        "statusline",
        "terminal.created",
        "terminal.deleted",
        "terminal.updated",
        "transcript.appended",
        "transcript.partial",
        "thread.created",
        "thread.deleted",
        "thread.status",
        "thread.activity",
        "thread.pullRequests",
        "thread.waits",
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
    const digest = fx.permission.inputDigest;
    expect(
      validate(def("PermissionDecisionRequest"), {
        decision: "deny",
        threadId: fx.thread.id,
        inputDigest: digest,
        message: "no",
      }),
    ).toBe(true);
    expect(validate(def("PermissionDecisionResponse"), { permission: fx.permission })).toBe(true);
    expect(validate(def("HookIngestRequest"), { hookEvent: "SessionStart", threadId: "t", payload: {} })).toBe(true);
    expect(
      validate(def("HookIngestRequest"), { hookEvent: "SubagentStart", tmuxPane: "%3", claudePid: 42, payload: {} }),
    ).toBe(true);
    const allow = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
    expect(validate(def("PermissionHookOutput"), allow)).toBe(true);
    expect(validate(def("PermissionHookOutput"), {})).toBe(true);
    expect(validate(def("HookIngestResponse"), { ok: true, permissionId: "prm_1", hookOutput: allow })).toBe(true);
    expect(validate(def("UpdateThreadRequest"), { pinned: true, done: false })).toBe(true);
    expect(validate(def("PromptRequest"), { text: "/model", asCommand: true })).toBe(true);
    expect(validate(def("PromptResponse"), { ok: true, delivery: "pending" })).toBe(true);
    expect(
      validate(def("TranscriptPage"), {
        threadId: fx.thread.id,
        sessionId: fx.session.id,
        messages: fx.messages,
        nextCursor: "c1",
      }),
    ).toBe(true);
    expect(validate(def("PtyClientMessage"), { type: "resize", cols: 120, rows: 40 })).toBe(true);
    expect(validate(def("PtyServerMessage"), { type: "ready", threadId: "t", viewSession: "ccx-view-1" })).toBe(true);
    expect(validate(def("ErrorResponse"), { error: { code: "gone", message: "expired" } })).toBe(true);
    expect(validate(def("ErrorResponse"), { error: { code: "branch_unmerged", message: "m" } })).toBe(true);
    expect(validate(def("HealthResponse"), { ok: true, version: "0", pid: 1, startedAt: 1 })).toBe(true);
    expect(validate(def("ListLanesResponse"), { lanes: [fx.lane] })).toBe(true);
    expect(validate(def("ListGroupsResponse"), { projectId: fx.project.id, groups: [fx.group] })).toBe(true);
    expect(validate(def("CreateGroupRequest"), { name: "Auth" })).toBe(true);
    expect(validate(def("CreateGroupRequest"), { name: "Auth", color: "teal" })).toBe(true);
    expect(validate(def("UpdateGroupRequest"), { order: 3, collapsed: true })).toBe(true);
    expect(validate(def("GroupResponse"), { group: fx.group })).toBe(true);
    expect(
      validate(def("DeleteGroupResponse"), { groupId: fx.group.id, projectId: fx.project.id, threadIds: [] }),
    ).toBe(true);
    expect(validate(def("UpdateThreadRequest"), { groupId: null })).toBe(true);
    expect(validate(def("UpdateThreadRequest"), { icon: null })).toBe(true);
    expect(validate(def("UpdateThreadRequest"), { read: true })).toBe(true);
    for (const icon of THREAD_ICON_KINDS) expect(validate(def("UpdateThreadRequest"), { icon }), icon).toBe(true);
    expect(validate(def("ListTerminalsResponse"), { threadId: "t", terminals: [fx.auxTerminal] })).toBe(true);
    const none = { files: 0, added: 0, removed: 0 };
    const counts = {
      folder: "/w",
      files: [{ path: "a.ts", added: 1, removed: 0 }],
      fileCount: 1,
      added: 1,
      removed: 0,
    };
    const changes = { ...counts, uncommitted: none, readAt: 1 };
    expect(validate(def("ThreadChangesResponse"), { threadId: "t", changes })).toBe(true);
    expect(validate(def("ThreadChangesResponse"), { threadId: "t" })).toBe(true);
    expect(validate(def("ThreadChangesResponse"), { threadId: "t", changes: counts })).toBe(false);
    expect(validate(def("CreateTerminalRequest"), {})).toBe(true);
    expect(validate(def("CreateTerminalRequest"), { title: "dev", cwd: "lane_0123456789abcdef" })).toBe(true);
    expect(validate(def("UpdateTerminalRequest"), { title: "server" })).toBe(true);
    expect(validate(def("TerminalResponse"), { terminal: fx.auxTerminal })).toBe(true);
    const stopped = {
      terminalId: fx.auxTerminal.id,
      title: "pnpm dev",
      running: true,
      command: "pnpm dev",
      ports: [5173],
    };
    expect(validate(def("DeleteTerminalResponse"), { terminalId: "x", threadId: "t", stopped })).toBe(true);
    expect(validate(def("CreateThreadRequest"), { projectId: "p", groupId: fx.group.id })).toBe(true);
    expect(
      validate(def("LaneShellResponse"), { ok: true, laneId: fx.lane.id, tmuxWindow: fx.lane.id, created: true }),
    ).toBe(true);
  });

  test("rejects malformed bodies", () => {
    expect(validate(def("CreateThreadRequest"), { kind: "fork" })).toBe(false);
    expect(validate(def("PromptRequest"), {})).toBe(false);
    expect(validate(def("PermissionDecisionRequest"), { decision: "maybe" })).toBe(false);
    expect(validate(def("PermissionDecisionRequest"), { decision: "allow" })).toBe(false);
    expect(
      validate(def("PermissionDecisionRequest"), { decision: "allow", threadId: "t", inputDigest: "x".repeat(64) }),
    ).toBe(false);
    expect(validate(def("HookIngestRequest"), { hookEvent: "Bogus", payload: {} })).toBe(false);
    expect(
      validate(def("PermissionHookOutput"), {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow", updatedPermissions: [] },
        },
      }),
    ).toBe(false);
    expect(validate(def("UpdateThreadRequest"), {})).toBe(false);
    expect(validate(def("UpdateThreadRequest"), { icon: "key.fill" })).toBe(false);
    expect(validate(def("UpdateThreadRequest"), { read: false })).toBe(false);
    expect(validate(def("CreateGroupRequest"), { name: "" })).toBe(false);
    expect(validate(def("CreateGroupRequest"), { name: "a\nb" })).toBe(false);
    expect(validate(def("CreateGroupRequest"), { name: "x", color: "red" })).toBe(false);
    expect(validate(def("UpdateGroupRequest"), {})).toBe(false);
    expect(validate(def("UpdateTerminalRequest"), {})).toBe(false);
    expect(validate(def("UpdateTerminalRequest"), { title: "a\nb" })).toBe(false);
    expect(validate("thread.schema.json#/$defs/AuxTerminal", { ...fx.auxTerminal, ports: [70000] })).toBe(false);
    expect(validate(def("UpdateGroupRequest"), { order: -1 })).toBe(false);
    expect(
      validate("event.schema.json", {
        type: "lane.conflict",
        seq: 1,
        ts: 1,
        payload: { lane: fx.lane, threadIds: ["only-one"] },
      }),
    ).toBe(false);
  });
});
