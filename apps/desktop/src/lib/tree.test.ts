import type { Project, Thread, ThreadStatus } from "@ccx/protocol";
import { describe, expect, it } from "vitest";
import { buildProjectTree, flattenTree, forkBreadcrumb, forkOrigin } from "./tree";

const project = (id: string, pinned = false): Project => ({
  id,
  name: id,
  repoPath: `~/code/${id}`,
  createdAt: Date.UTC(2026, 0, 1),
  pinned,
});

let seq = 0;
function thread(id: string, projectId: string, status: ThreadStatus, extra: Partial<Thread> = {}): Thread {
  const createdAt = Date.UTC(2026, 0, 1, 0, seq++);
  return {
    id,
    projectId,
    title: id,
    kind: extra.parentThreadId ? "fork" : "issue",
    worktreePath: `/wt/${id}`,
    branch: id,
    tmuxWindow: id,
    pinned: false,
    status,
    sessionIds: [`s_${id}`],
    activeSessionId: `s_${id}`,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  };
}

const rows = (projects: Project[], threads: Thread[], projectId: string) => {
  const group = buildProjectTree(projects, threads).find((g) => g.project.id === projectId);
  return flattenTree(group?.roots ?? []).map((r) => `${"  ".repeat(r.depth)}${r.thread.id}`);
};

describe("buildProjectTree", () => {
  it("keeps creation order among siblings when nothing needs input", () => {
    const threads = [thread("a", "p", "idle"), thread("b", "p", "working"), thread("c", "p", "done")];
    expect(rows([project("p")], threads, "p")).toEqual(["a", "b", "c"]);
  });

  it("floats needs_input threads to the top of their project", () => {
    const threads = [thread("a", "p", "idle"), thread("b", "p", "working"), thread("c", "p", "needs_input")];
    expect(rows([project("p")], threads, "p")).toEqual(["c", "a", "b"]);
  });

  it("puts pinned threads after needs_input ones and before the rest", () => {
    const threads = [
      thread("a", "p", "idle"),
      thread("b", "p", "dormant", { pinned: true }),
      thread("c", "p", "needs_input"),
    ];
    expect(rows([project("p")], threads, "p")).toEqual(["c", "b", "a"]);
  });

  it("only reorders within a project, never across projects", () => {
    const threads = [thread("a", "p1", "idle"), thread("b", "p2", "idle"), thread("c", "p2", "needs_input")];
    const projects = [project("p1"), project("p2")];
    expect(rows(projects, threads, "p1")).toEqual(["a"]);
    expect(rows(projects, threads, "p2")).toEqual(["c", "b"]);
  });

  it("nests forks under their parent at any depth", () => {
    const threads = [
      thread("root", "p", "working"),
      thread("other", "p", "idle"),
      thread("fork1", "p", "idle", { parentThreadId: "root" }),
      thread("fork2", "p", "idle", { parentThreadId: "fork1" }),
    ];
    expect(rows([project("p")], threads, "p")).toEqual(["root", "  fork1", "    fork2", "other"]);
  });

  it("floats a subtree whose fork needs input, keeping the fork under its parent", () => {
    const threads = [
      thread("first", "p", "idle"),
      thread("parent", "p", "working"),
      thread("child-a", "p", "idle", { parentThreadId: "parent" }),
      thread("child-b", "p", "needs_input", { parentThreadId: "parent" }),
    ];
    expect(rows([project("p")], threads, "p")).toEqual(["parent", "  child-b", "  child-a", "first"]);
  });

  it("promotes forks whose parent is missing or in another project to top level", () => {
    const threads = [
      thread("x", "p1", "idle"),
      thread("orphan", "p2", "idle", { parentThreadId: "deleted" }),
      thread("cross", "p2", "idle", { parentThreadId: "x" }),
    ];
    expect(rows([project("p1"), project("p2")], threads, "p2")).toEqual(["orphan", "cross"]);
  });

  it("does not loop forever on a parent cycle", () => {
    const threads = [
      thread("a", "p", "idle", { parentThreadId: "b" }),
      thread("b", "p", "idle", { parentThreadId: "a" }),
    ];
    const out = rows([project("p")], threads, "p");
    expect(out.map((r) => r.trim()).sort()).toEqual(["a", "b"]);
  });

  it("counts needs_input threads and lists pinned projects first", () => {
    const threads = [
      thread("a", "p1", "needs_input"),
      thread("b", "p2", "needs_input"),
      thread("c", "p2", "needs_input"),
    ];
    const groups = buildProjectTree([project("p1"), project("p2", true)], threads);
    expect(groups.map((g) => [g.project.id, g.needsInputCount])).toEqual([
      ["p2", 2],
      ["p1", 1],
    ]);
  });
});

describe("forkBreadcrumb", () => {
  it("names the parent and fork message index", () => {
    const parent = thread("feat", "p", "idle", { title: "feat-auth" });
    const fork = thread("f", "p", "idle", { parentThreadId: "feat", forkPointMessageIndex: 14 });
    expect(forkBreadcrumb(fork, [parent, fork])).toBe("branched from feat-auth · msg #14");
    // Split for rendering, so a narrow tab truncates the parent title but keeps "msg #N".
    expect(forkOrigin(fork, [parent, fork])).toEqual({ from: "branched from feat-auth", at: "msg #14" });
  });

  it("handles a deleted parent and a missing index", () => {
    const fork = thread("f", "p", "idle", { parentThreadId: "gone" });
    expect(forkBreadcrumb(fork, [fork])).toBe("branched from deleted thread");
  });

  it("is undefined for non-forks", () => {
    const t = thread("t", "p", "idle");
    expect(forkBreadcrumb(t, [t])).toBeUndefined();
  });
});
