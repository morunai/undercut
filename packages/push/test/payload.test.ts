import { describe, expect, test } from "bun:test";
import {
  MAX_PAYLOAD_BYTES,
  PERMISSION_ACTION_ALLOW,
  PERMISSION_ACTION_DENY,
  PERMISSION_CATEGORY,
  PayloadTooLargeError,
  assertPayloadSize,
  collapseIdFor,
  done,
  needsInput,
  payloadBytes,
  permissionRequest,
  permissionResolved,
  summarizeToolInput,
  truncate,
} from "../src/payload.ts";

const thread = { id: "thr_01JF8Z3K9Q", title: "feat-auth", projectName: "Project A" };
const NOW = 1_765_600_000_000;

describe("permissionRequest", () => {
  const n = permissionRequest(
    thread,
    { id: "perm_7f3a", toolName: "Bash", toolInput: { command: "npm run test -- --watch=false", description: "Run tests" }, expiresAt: NOW + 120_000 },
    { now: () => NOW },
  );

  test("snapshot", () => {
    expect(n).toMatchSnapshot();
  });

  test("contract fields", () => {
    const aps = n.payload.aps as Record<string, unknown>;
    expect(aps.category).toBe(PERMISSION_CATEGORY);
    expect(aps.category).toBe("CCX_PERMISSION");
    expect(PERMISSION_ACTION_ALLOW).toBe("ALLOW");
    expect(PERMISSION_ACTION_DENY).toBe("DENY");
    expect(aps["thread-id"]).toBe(thread.id);
    expect(aps["interruption-level"]).toBe("time-sensitive");
    expect(aps["mutable-content"]).toBe(1);
    expect(n.payload.ccx).toMatchObject({ permissionId: "perm_7f3a", threadId: thread.id });
    expect(n.collapseId).toBe("perm_7f3a");
    expect(n.pushType).toBe("alert");
    expect(n.priority).toBe(10);
    expect(n.expiration).toBe(Math.floor((NOW + 120_000) / 1000));
  });

  test("mcp tool label and JSON fallback body", () => {
    const m = permissionRequest(thread, { id: "p", toolName: "mcp__github__create_issue", toolInput: { title: "Bug" } });
    expect((m.payload.aps as { alert: { title: string; body: string } }).alert).toMatchObject({
      title: "Allow github · create_issue?",
      body: '{"title":"Bug"}',
    });
    expect(m.expiration).toBeUndefined();
  });

  test("explicit summary wins over toolInput", () => {
    const m = permissionRequest(thread, { id: "p", toolName: "Bash", toolInput: { command: "rm -rf /" }, summary: "custom" });
    expect((m.payload.aps as { alert: { body: string } }).alert.body).toBe("custom");
  });

  test("huge command is truncated to fit 4KB", () => {
    const big = "echo " + "x".repeat(20_000);
    const m = permissionRequest(thread, { id: "p", toolName: "Bash", toolInput: { command: big } });
    const body = (m.payload.aps as { alert: { body: string } }).alert.body;
    expect(payloadBytes(m.payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(body.endsWith("…")).toBe(true);
    expect(body.startsWith("echo xxx")).toBe(true);
  });

  test("multi-byte content: fits 4KB by bytes and never splits surrogate pairs", () => {
    const big = "🚀".repeat(3000) + "日本語".repeat(1000);
    const longThread = { ...thread, title: "t".repeat(50) };
    const m = permissionRequest(longThread, { id: "p", toolName: "Bash", toolInput: { command: big } });
    expect(payloadBytes(m.payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    const body = (m.payload.aps as { alert: { body: string } }).alert.body;
    expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
    expect(Buffer.from(body, "utf8").toString("utf8")).toBe(body);
  });

  test("escaping-heavy content still fits (JSON escapes count toward size)", () => {
    const big = '"\\\n\u0001'.repeat(5000);
    const m = permissionRequest(thread, { id: "p", toolName: "Bash", toolInput: { command: big } });
    expect(payloadBytes(m.payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
  });

  test("long permission ids get a hashed ≤64-byte collapse id but keep the full id in ccx", () => {
    const id = "perm_" + "a".repeat(100);
    const m = permissionRequest(thread, { id, toolName: "Read", toolInput: { file_path: "/x" } });
    expect(Buffer.byteLength(m.collapseId!)).toBeLessThanOrEqual(64);
    expect(m.collapseId).toBe(collapseIdFor(id));
    expect((m.payload.ccx as { permissionId: string }).permissionId).toBe(id);
  });

  test("past expiresAt still yields a future expiration", () => {
    const m = permissionRequest(thread, { id: "p", toolName: "Read", expiresAt: NOW - 10_000 }, { now: () => NOW });
    expect(m.expiration).toBe(Math.floor(NOW / 1000) + 1);
  });
});

describe("needsInput / done / permissionResolved", () => {
  test("needsInput snapshot", () => {
    expect(needsInput(thread, { message: "Claude needs your permission to use Bash" })).toMatchSnapshot();
  });
  test("needsInput default message, no project", () => {
    expect(needsInput({ id: "t1", title: "fix-cart" })).toMatchSnapshot();
  });
  test("done snapshot", () => {
    expect(done(thread, { summary: "Added JWT refresh and 12 tests." })).toMatchSnapshot();
  });
  test("done failed", () => {
    const n = done(thread, { failed: true });
    expect(n.payload.ccx).toEqual({ type: "done", threadId: thread.id, status: "failed" });
    expect((n.payload.aps as { alert: { body: string } }).alert.body).toBe("Failed");
  });
  test("permissionResolved is a background push", () => {
    expect(permissionResolved(thread, "perm_7f3a", "allow")).toMatchSnapshot();
  });
  test("all builders stay under 4KB with absurd input", () => {
    const huge = { id: "t".repeat(200), title: "T".repeat(10_000), projectName: "P".repeat(10_000) };
    for (const n of [needsInput(huge, { message: "m".repeat(10_000) }), done(huge, { summary: "s".repeat(10_000) })]) {
      expect(payloadBytes(n.payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    }
  });
});

describe("helpers", () => {
  test("assertPayloadSize", () => {
    expect(() => assertPayloadSize({ a: "x".repeat(4000) })).not.toThrow();
    expect(() => assertPayloadSize({ a: "x".repeat(4100) })).toThrow(PayloadTooLargeError);
  });
  test("truncate", () => {
    expect(truncate("hello", 10)).toBe("hello");
    expect(truncate("hello world", 6)).toBe("hello…");
    expect(truncate("🚀🚀🚀", 2)).toBe("🚀…");
    expect(truncate("abc", 0)).toBe("");
  });
  test("summarizeToolInput", () => {
    expect(summarizeToolInput("Edit", { file_path: "/a/b.ts", old_string: "x" })).toBe("/a/b.ts");
    expect(summarizeToolInput("WebFetch", { url: "https://e.com" })).toBe("https://e.com");
    expect(summarizeToolInput("Bash", {})).toBe("Run a shell command");
    expect(summarizeToolInput("Unknown", undefined)).toBe("Unknown");
  });
});
