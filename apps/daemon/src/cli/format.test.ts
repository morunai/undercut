import { describe, expect, test } from "bun:test";
import type { Event } from "@ccx/protocol";
import { makeProject, makeThread } from "./fake-daemon";
import { formatEvent, renderState, renderThreadTree } from "./format";

describe("renderThreadTree", () => {
  test("forks nest under their parent with ↳; roots needing input come first", () => {
    const p = makeProject();
    const a = makeThread(p.id, { title: "A", status: "idle", createdAt: 1 });
    const b = makeThread(p.id, { title: "B", status: "needs_input", createdAt: 2 });
    const a1 = makeThread(p.id, { title: "A1", kind: "fork", parentThreadId: a.id, status: "working", createdAt: 3 });
    const a1x = makeThread(p.id, { title: "A1x", kind: "fork", parentThreadId: a1.id, status: "done", createdAt: 4 });
    const lines = renderThreadTree([a1x, a1, a, b]);
    expect(lines).toEqual([
      `  ◆ ${b.id}  needs_input B`,
      `  ○ ${a.id}  idle        A`,
      `  ↳ ● ${a1.id}  working     A1`,
      `    ↳ ✓ ${a1x.id}  done        A1x`,
    ]);
  });

  test("orphaned forks become roots and parent cycles never drop or loop", () => {
    const p = makeProject();
    const orphan = makeThread(p.id, { kind: "fork", parentThreadId: "thr_gone" });
    const x = makeThread(p.id, { title: "x" });
    const y = makeThread(p.id, { title: "y", parentThreadId: x.id });
    x.parentThreadId = y.id;
    const lines = renderThreadTree([orphan, x, y]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toStartWith(`  ○ ${orphan.id}`);
  });

  test("status note is shown after the title", () => {
    const t = makeThread("prj_x", { title: "T", statusNote: "running tests" });
    expect(renderThreadTree([t])[0]).toEndWith("T  — running tests");
  });
});

test("renderState groups by project", () => {
  const p = makeProject({ name: "api", repoPath: "/srv/api" });
  const q = makeProject({ name: "empty" });
  const t = makeThread(p.id);
  const state = { seq: 0, projects: [p, q], threads: [t], sessions: [], agents: [], statuslines: [], permissions: [] };
  expect(renderState(state)).toEqual([
    `api  ${p.id}  /srv/api  (1 thread)`,
    expect.stringContaining(t.id),
    `empty  ${q.id}  /srv/web  (0 threads)`,
    "  (no threads)",
  ]);
  expect(renderState({ ...state, projects: [] })[0]).toContain("no projects");
});

describe("formatEvent", () => {
  const ts = new Date(2026, 0, 1, 9, 5, 7).getTime();

  test("thread.status", () => {
    const e = {
      type: "thread.status",
      seq: 3,
      ts,
      threadId: "thr_a",
      payload: { threadId: "thr_a", previousStatus: "idle", status: "working" },
    } as Event;
    expect(formatEvent(e)).toBe(`09:05:07  thread.status        ${"thr_a".padEnd(30)} idle → working ●`);
  });

  test("thread id falls back to the payload; unknown types still print", () => {
    const t = makeThread("prj_x", { title: "Hi" });
    const created = { type: "thread.created", seq: 1, ts, payload: { thread: t } } as Event;
    expect(formatEvent(created)).toContain(t.id);
    expect(formatEvent(created)).toContain('"Hi" task [idle]');
    const odd = { type: "future.thing", seq: 2, ts, payload: { a: 1 } } as unknown as Event;
    expect(formatEvent(odd)).toEndWith('{"a":1}');
  });
});
