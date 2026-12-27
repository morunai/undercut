import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, PERMISSION_EXPIRY_MS, type PermissionRequest, type ThreadStatus } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events";
import { ID_PATTERN } from "../ids";
import type { BusEvent } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeThread, T0 } from "../store/fixtures";
import { tempDir } from "../testing";
import { auditPath, createFileAuditLog, MemoryAuditLog, redact } from "./audit";
import { DaemonPermissionBroker, hookOutputFor, type TimerApi } from "./broker";
import { inputDigest, newPermissionId, sanitizeLine, summarize } from "./digest";
import { RecordingPusher } from "./push";

let clock: ManualClock;
let store: SqliteStore;
let bus: InMemoryEventBus;
let events: BusEvent[];
let audit: MemoryAuditLog;
let pusher: RecordingPusher;
let statuses: { id: string; status: ThreadStatus }[];
let timers: { fn: () => void; ms: number; cleared: boolean }[];
let broker: DaemonPermissionBroker;

const fakeTimers: TimerApi = {
  set(fn, ms) {
    const t = { fn, ms, cleared: false };
    timers.push(t);
    return t;
  },
  clear(h) {
    (h as { cleared: boolean }).cleared = true;
  },
};

const BASH = { command: "touch x.txt", description: "Create empty file x.txt" };

function setup() {
  clock = new ManualClock(T0);
  store = createStore({ path: ":memory:", clock });
  bus = new InMemoryEventBus({ clock });
  events = [];
  bus.subscribe((e) => events.push(e));
  audit = new MemoryAuditLog();
  pusher = new RecordingPusher();
  statuses = [];
  timers = [];
  store.insertProject(makeProject());
  store.insertThread(makeThread({ id: "thr_a", status: "working" }));
  store.insertThread(makeThread({ id: "thr_b" }));
  store.insertThread(makeThread({ id: "thr_u", unmanaged: true, tmuxWindow: "" }));
  broker = new DaemonPermissionBroker({
    store,
    bus,
    clock,
    audit,
    pusher,
    timers: fakeTimers,
    threads: {
      setStatus(id, status) {
        statuses.push({ id, status });
        const t = store.updateThread(id, { status });
        return t;
      },
    },
  });
}

beforeEach(setup);
afterEach(() => {
  broker.dispose();
  store.close();
});

function request(over: Partial<Parameters<DaemonPermissionBroker["create"]>[0]> = {}): PermissionRequest {
  return broker.create({ threadId: "thr_a", sessionId: "s1", toolName: "Bash", toolInput: BASH, ...over });
}

function decision(p: PermissionRequest, d: "allow" | "deny", message?: string) {
  return { decision: d, threadId: p.threadId, inputDigest: p.inputDigest, ...(message ? { message } : {}) } as const;
}

function expectCcx(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe(code as CcxError["code"]);
    return;
  }
  throw new Error(`expected CcxError(${code})`);
}

describe("digest helpers", () => {
  test("inputDigest = sha256(canonicalJson) and ignores key order", () => {
    const a = inputDigest({ b: 1, a: { d: [1, "x"], c: true } });
    const b = inputDigest({ a: { c: true, d: [1, "x"] }, b: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    const expected = new Bun.CryptoHasher("sha256")
      .update(canonicalJson({ a: { c: true, d: [1, "x"] }, b: 1 }))
      .digest("hex");
    expect(a).toBe(expected);
  });

  test("permission ids carry ≥128 random bits and match the id pattern", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newPermissionId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(ID_PATTERN);
  });

  test("summary is one sanitized line ≤ 200 chars", () => {
    expect(summarize("Bash", BASH)).toBe("Bash: touch x.txt");
    expect(summarize("Edit", { file_path: "/r/a.ts", old_string: "x" })).toBe("Edit: /r/a.ts");
    expect(summarize("mcp__x__y", { n: 1 })).toBe("mcp__x__y");
    const s = summarize("Bash", { command: `echo \u202eevil\u202c\n\x1b[2J${"a".repeat(500)}` });
    expect(s.length).toBeLessThanOrEqual(200);
    expect(
      [...s].some((c) => {
        const n = c.charCodeAt(0);
        return n < 0x20 || (n >= 0x202a && n <= 0x202e);
      }),
    ).toBe(false);
    expect(sanitizeLine("a\tb\r\nc", 10)).toBe("a b c");
  });
});

describe("create", () => {
  test("pending record, events, needs_input, audit, push, expiry timer", () => {
    const p = request({ permissionMode: "default" });
    expect(p.id).toMatch(ID_PATTERN);
    expect(p).toMatchObject({
      threadId: "thr_a",
      sessionId: "s1",
      toolName: "Bash",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + PERMISSION_EXPIRY_MS,
      inputDigest: inputDigest(BASH),
      summary: "Bash: touch x.txt",
      permissionMode: "default",
    });
    expect(store.getPermission(p.id)).toEqual(p);
    expect(events.map((e) => e.type)).toEqual(["permission.requested"]);
    expect(statuses).toEqual([{ id: "thr_a", status: "needs_input" }]);
    expect(audit.kinds()).toEqual(["permission.requested"]);
    expect(pusher.calls).toEqual([{ kind: "requested", id: p.id }]);
    expect(timers.map((t) => t.ms)).toEqual([PERMISSION_EXPIRY_MS]);
  });

  test("an agent that waits longer than Claude Code's hook says so", () => {
    expect(request({ expiryMs: 3600_000 }).expiresAt).toBe(T0 + 3600_000);
    expect(timers.map((t) => t.ms)).toEqual([3600_000]);
  });

  test("unknown or unmanaged threads never get a record (Q6)", () => {
    expectCcx(() => request({ threadId: "thr_nope" }), "not_found");
    expectCcx(() => request({ threadId: "thr_u" }), "forbidden");
    expect(store.listPermissions()).toEqual([]);
  });
});

describe("decide (H2 baseline: any client, bound to id + threadId + inputDigest, one-shot)", () => {
  test("allow → D13 allow JSON to the waiting hook, status working, audited", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    clock.advance(1234);
    const decided = broker.decide(p.id, decision(p, "allow"), "remote");
    expect(decided).toMatchObject({ status: "allowed", decidedBy: "remote", resolvedAt: T0 + 1234 });
    const outcome = await waiting;
    expect(outcome.output).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    expect(statuses.at(-1)).toEqual({ id: "thr_a", status: "working" });
    const entry = audit.entries.find((e) => e.kind === "permission.decided");
    expect(entry).toMatchObject({
      permissionId: p.id,
      decision: "allow",
      latencyMs: 1234,
      actor: { listener: "remote" },
    });
    expect(events.at(-1)?.type).toBe("permission.resolved");
    expect(pusher.calls.at(-1)).toEqual({ kind: "resolved", id: p.id });
    expect(timers[0]?.cleared).toBe(true);
  });

  test("deny carries the sanitized message; the audit log only records its length", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    broker.decide(p.id, decision(p, "deny", "no \x1b[31mway\x07"));
    expect((await waiting).output).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no [31mway" } },
    });
    const entry = audit.entries.find((e) => e.kind === "permission.decided");
    expect(entry?.messageLength).toBe(10);
    expect(JSON.stringify(audit.entries)).not.toContain("way");
  });

  test("a question: allowed only with an answer to each; its own input goes back with them, nothing is logged", async () => {
    const toolInput = {
      questions: [
        { question: "Which one?", options: [{ label: "A" }, { label: "B" }] },
        { question: "Which ones?", multiSelect: true, options: [{ label: "C" }, { label: "D" }] },
      ],
      metadata: { source: "x" },
    };
    const p = request({ toolName: "AskUserQuestion", toolInput });
    const waiting = broker.awaitOutcome(p.id);
    const answer = (answers?: Record<string, string>) =>
      broker.decide(p.id, { ...decision(p, "allow"), ...(answers ? { answers } : {}) });
    const incomplete: (Record<string, string> | undefined)[] = [
      undefined,
      {},
      { "Which one?": "A" },
      { "Which one?": "A", "Which ones?": " \u0007 " },
      { "Which one?": "A", "Which ones?": "C", "Another?": "x" },
    ];
    for (const answers of incomplete) expectCcx(() => answer(answers), "bad_request");
    expect(store.getPermission(p.id)?.status).toBe("pending");
    const secret = "my own words";
    expect(answer({ "Which one?": secret, "Which ones?": "C, D" }).status).toBe("allowed");
    expect((await waiting).output.hookSpecificOutput?.decision).toEqual({
      behavior: "allow",
      updatedInput: { ...toolInput, answers: { "Which one?": secret, "Which ones?": "C, D" } },
    });
    expect(JSON.stringify(audit.entries)).not.toContain(secret);
  });

  test("a question whose answer would not fit through the hook stays open for the terminal; deny needs none", async () => {
    const big = { questions: [{ question: "Q?", options: [{ label: "A", preview: "x".repeat(61 * 1024) }] }] };
    const p = request({ toolName: "AskUserQuestion", toolInput: big });
    const waiting = broker.awaitOutcome(p.id);
    expectCcx(() => broker.decide(p.id, { ...decision(p, "allow"), answers: { "Q?": "A" } }), "bad_request");
    expect(store.getPermission(p.id)?.status).toBe("pending");
    broker.decide(p.id, decision(p, "deny"));
    expect((await waiting).output.hookSpecificOutput?.decision).toEqual({ behavior: "deny" });
  });

  test("a plan goes back as it came; no other tool's input does, and none takes answers", async () => {
    const plan = { plan: "# One step", planFilePath: "/Users/me/plan.md" };
    const p = request({ toolName: "ExitPlanMode", toolInput: plan });
    const waiting = broker.awaitOutcome(p.id);
    expectCcx(() => broker.decide(p.id, { ...decision(p, "allow"), answers: { x: "y" } }), "bad_request");
    broker.decide(p.id, decision(p, "allow"));
    expect((await waiting).output.hookSpecificOutput?.decision).toEqual({ behavior: "allow", updatedInput: plan });
    const b = request();
    const bash = broker.awaitOutcome(b.id);
    expectCcx(() => broker.decide(b.id, { ...decision(b, "allow"), answers: { x: "y" } }), "bad_request");
    broker.decide(b.id, decision(b, "allow"));
    expect((await bash).output.hookSpecificOutput?.decision).toEqual({ behavior: "allow" });
  });

  test("threadId or digest mismatch → 409 and the request stays pending", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    expectCcx(() => broker.decide(p.id, { ...decision(p, "allow"), threadId: "thr_b" }), "conflict");
    expectCcx(() => broker.decide(p.id, { ...decision(p, "allow"), inputDigest: "f".repeat(64) }), "conflict");
    expect(store.getPermission(p.id)?.status).toBe("pending");
    expect(audit.kinds().filter((k) => k === "permission.decision_rejected")).toHaveLength(2);
    broker.decide(p.id, decision(p, "deny"));
    expect((await waiting).permission.status).toBe("denied");
  });

  test("unknown id → 404", () => {
    expectCcx(
      () => broker.decide("prm_nope", { decision: "allow", threadId: "thr_a", inputDigest: "0".repeat(64) }),
      "not_found",
    );
  });

  test("one-shot: two concurrent decisions → exactly one wins, the other 409", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    const results = await Promise.allSettled([
      Promise.resolve().then(() => broker.decide(p.id, decision(p, "allow"), "remote")),
      Promise.resolve().then(() => broker.decide(p.id, decision(p, "deny"), "local")),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as CcxError).code).toBe("conflict");
    expect((await waiting).permission.status).toBe("allowed");
    expect(audit.kinds().filter((k) => k === "permission.decided")).toHaveLength(1);
  });

  test("after expiry (580 s) → 410 and the hook gets {}", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    clock.advance(PERMISSION_EXPIRY_MS);
    expectCcx(() => broker.decide(p.id, decision(p, "allow")), "gone");
    const outcome = await waiting;
    expect(outcome.output).toEqual({});
    expect(outcome.permission).toMatchObject({ status: "expired", decidedBy: "daemon" });
    // needs_input stays: the TUI prompt is still on screen.
    expect(statuses).toEqual([{ id: "thr_a", status: "needs_input" }]);
  });

  test("the expiry timer expires the record and answers {}", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    clock.advance(PERMISSION_EXPIRY_MS);
    timers[0]?.fn();
    expect((await waiting).output).toEqual({});
    expect(store.getPermission(p.id)?.status).toBe("expired");
    expect(audit.kinds()).toContain("permission.expired");
  });

  test("no open hook connection → the decision cannot be delivered: cancelled, 410", () => {
    const p = request();
    expectCcx(() => broker.decide(p.id, decision(p, "allow")), "gone");
    expect(store.getPermission(p.id)).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
  });
});

describe("races with the terminal (D14, D16, S2)", () => {
  test("terminal No/Esc first: hook disconnects → cancelled, {} and a later phone decision gets 410", async () => {
    const p = request();
    const ac = new AbortController();
    const waiting = broker.awaitOutcome(p.id, ac.signal);
    ac.abort();
    const outcome = await waiting;
    expect(outcome.output).toEqual({});
    expect(outcome.permission).toMatchObject({ status: "cancelled", decidedBy: "terminal" });
    expect(statuses.at(-1)).toEqual({ id: "thr_a", status: "working" });
    expectCcx(() => broker.decide(p.id, decision(p, "allow"), "remote"), "gone");
    expect(audit.entries.find((e) => e.kind === "permission.cancelled")?.reason).toBe("hook_disconnected");
  });

  test("terminal Yes first: matching PostToolUse cancels; the phone gets 410", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    const other = request({ toolInput: { command: "rm -rf build" } });
    const otherWaiting = broker.awaitOutcome(other.id);
    const cancelled = broker.cancelForSession("s1", "answered_in_terminal", {
      toolName: "Bash",
      inputDigest: inputDigest(BASH),
    });
    expect(cancelled.map((c) => c.id)).toEqual([p.id]);
    expect((await waiting).output).toEqual({});
    expect(store.getPermission(other.id)?.status).toBe("pending");
    expectCcx(() => broker.decide(p.id, decision(p, "allow")), "gone");
    broker.decide(other.id, decision(other, "allow"));
    expect((await otherWaiting).permission.status).toBe("allowed");
  });

  test("phone first: the decision is delivered; the later terminal disconnect changes nothing", async () => {
    const p = request();
    const ac = new AbortController();
    const waiting = broker.awaitOutcome(p.id, ac.signal);
    broker.decide(p.id, decision(p, "allow"));
    ac.abort();
    expect((await waiting).permission.status).toBe("allowed");
    expect(broker.cancelForSession("s1", "answered_in_terminal")).toEqual([]);
    expect(store.getPermission(p.id)?.status).toBe("allowed");
  });

  test("an already aborted signal cancels at once", async () => {
    const p = request();
    const ac = new AbortController();
    ac.abort();
    expect((await broker.awaitOutcome(p.id, ac.signal)).permission.status).toBe("cancelled");
  });

  test("awaitOutcome on a settled record resolves at once with its output", async () => {
    const p = request();
    const w = broker.awaitOutcome(p.id);
    broker.decide(p.id, decision(p, "deny"));
    await w;
    const again = await broker.awaitOutcome(p.id);
    expect(again.output.hookSpecificOutput?.decision.behavior).toBe("deny");
    await expect(broker.awaitOutcome("prm_missing")).rejects.toBeInstanceOf(CcxError);
  });

  test("cancelForSession respects the agent context and the except filter", () => {
    const main = request();
    const sub = request({ agentId: "a1", toolInput: { command: "make" } });
    expect(broker.cancelForSession("s1", "answered_in_terminal", { agentId: "a1" }).map((p) => p.id)).toEqual([sub.id]);
    expect(
      broker.cancelForSession("s1", "answered_in_terminal", {
        agentId: null,
        except: { toolName: "Bash", inputDigest: main.inputDigest },
      }),
    ).toEqual([]);
    expect(broker.cancelForSession("s1", "session_ended").map((p) => p.id)).toEqual([main.id]);
    expect(store.getPermission(main.id)?.decidedBy).toBe("daemon");
  });

  test("thread deletion releases a waiting hook with {}", async () => {
    const p = request();
    const waiting = broker.awaitOutcome(p.id);
    store.deleteThread("thr_a");
    bus.publish("thread.deleted", { threadId: "thr_a" }, "thr_a");
    expect((await waiting).output).toEqual({});
  });
});

describe("expiry and recovery", () => {
  test("expireDue only touches records past expiresAt", () => {
    const a = request();
    clock.advance(10_000);
    const b = request({ toolInput: { command: "b" } });
    expect(broker.expireDue(T0 + PERMISSION_EXPIRY_MS).map((p) => p.id)).toEqual([a.id]);
    expect(store.getPermission(b.id)?.status).toBe("pending");
  });

  test("abandonPending expires records nobody waits for (previous daemon run)", () => {
    const a = request();
    const b = request({ toolInput: { command: "b" } });
    void broker.awaitOutcome(b.id);
    expect(broker.abandonPending().map((p) => p.id)).toEqual([a.id]);
    expect(store.getPermission(a.id)?.resolvedAt).toBe(T0);
  });
});

describe("toolUseId correlation (D17)", () => {
  test("from the most recent PreToolUse with the same session + tool + input", () => {
    broker.notePreToolUse("s1", "toolu_old", "Bash", BASH);
    broker.notePreToolUse("s1", "toolu_new", "Bash", { description: BASH.description, command: BASH.command });
    broker.notePreToolUse("s2", "toolu_other_session", "Bash", BASH);
    expect(request().toolUseId).toBe("toolu_new");
    // consumed: the next identical request does not reuse it
    expect(request().toolUseId).toBeUndefined();
  });

  test("a PreToolUse older than the TTL is ignored", () => {
    broker.notePreToolUse("s1", "toolu_stale", "Bash", BASH);
    clock.advance(61_000);
    expect(request().toolUseId).toBeUndefined();
  });

  test("a late PreToolUse fills in the pending request and publishes permission.updated", () => {
    const p = request();
    broker.notePreToolUse("s1", "toolu_late", "Bash", BASH);
    expect(store.getPermission(p.id)?.toolUseId).toBe("toolu_late");
    expect(events.at(-1)).toMatchObject({ type: "permission.updated", threadId: "thr_a" });
  });
});

test("hookOutputFor: only allowed/denied produce a decision", () => {
  const base = {
    id: "prm_x",
    threadId: "t",
    toolName: "Bash",
    toolInput: {},
    inputDigest: "0".repeat(64),
    createdAt: 0,
    expiresAt: 0,
  };
  for (const status of ["pending", "expired", "cancelled"] as const)
    expect(hookOutputFor({ ...base, status })).toEqual({});
  expect(hookOutputFor({ ...base, status: "denied" }).hookSpecificOutput?.decision).toEqual({ behavior: "deny" });
});

describe("file audit log (0002 D16 / C35)", () => {
  test("JSONL, 0600, request → decision lines with the same permissionId, no secrets", async () => {
    const dir = tempDir("audit-");
    const path = auditPath(dir);
    const canary = `ccx_${"A".repeat(43)}`;
    const fileAudit = createFileAuditLog({ path, clock });
    broker.dispose();
    broker = new DaemonPermissionBroker({ store, bus, clock, audit: fileAudit, timers: fakeTimers });
    const p = broker.create({
      threadId: "thr_a",
      sessionId: "s1",
      toolName: "Bash",
      toolInput: { command: `curl -H "Authorization: Bearer ${canary}" x` },
    });
    const w = broker.awaitOutcome(p.id);
    broker.decide(p.id, decision(p, "allow"));
    await w;
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.kind)).toEqual(["permission.requested", "permission.decided"]);
    expect(new Set(lines.map((l) => l.permissionId))).toEqual(new Set([p.id]));
    expect(lines[0].ts).toBe(T0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain(canary);
    expect(redact(`x ${canary} Bearer abc sk-ant-zzz`)).toBe("x <redacted> <redacted> <redacted>");
  });

  test("rotates at maxBytes and keeps `keep` files", () => {
    const dir = tempDir("audit-rot-");
    const path = join(dir, "audit.jsonl");
    writeFileSync(path, "");
    const log = createFileAuditLog({ path, clock, maxBytes: 200, keep: 2 });
    for (let i = 0; i < 20; i++) log.write({ kind: "test", n: i, pad: "x".repeat(50) });
    expect(statSync(path).size).toBeLessThanOrEqual(200);
    expect(statSync(`${path}.1`).size).toBeGreaterThan(0);
    expect(statSync(`${path}.2`).size).toBeGreaterThan(0);
    expect(() => statSync(`${path}.3`)).toThrow();
  });
});
