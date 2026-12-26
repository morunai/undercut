/** Store support for the ADR 0001/0002 contract fields (migration v2) and the new Store methods. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ManualClock } from "../clock";
import { makeAgent, makePermission, makeProject, makeSession, makeThread, T0 } from "./fixtures";
import { createStore, MIGRATIONS, migrate, type SqliteStore } from "./index";

let clock: ManualClock;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock(T0 + 1_000);
  store = createStore({ path: ":memory:", clock });
  store.insertProject(makeProject());
  store.insertThread(makeThread());
});

afterEach(() => store.close());

describe("threads", () => {
  test("new optional fields round-trip, patch and filter", () => {
    const fork = makeThread({
      id: "thr_f",
      kind: "fork",
      parentThreadId: "thr_a",
      status: "dormant",
      pendingSessionId: "ses_x",
      forkPointMessageIndex: 4,
      tmuxWindowId: "@2",
      tmuxPaneId: "%2",
      permissionMode: "auto",
      spawnedBy: "thr_a",
    });
    // A fork remembers its origin (forkedFromThreadId defaults to the parent at insert).
    expect(store.insertThread(fork)).toEqual({ ...fork, forkedFromThreadId: "thr_a" });
    const ext = makeThread({ id: "thr_u", status: "exited", exitCode: 1, unmanaged: true, awaitingTrust: true });
    expect(store.insertThread(ext)).toEqual(ext);

    expect(store.listThreads({ tmuxPaneId: "%2" }).map((t) => t.id)).toEqual(["thr_f"]);
    expect(store.listThreads({ pendingSessionId: "ses_x" }).map((t) => t.id)).toEqual(["thr_f"]);
    expect(store.listThreads({ unmanaged: true }).map((t) => t.id)).toEqual(["thr_u"]);
    expect(store.listThreads({ unmanaged: false }).map((t) => t.id)).toEqual(["thr_a", "thr_f"]);

    const t = store.updateThread("thr_f", {
      pendingSessionId: null,
      parentThreadId: null,
      awaitingTrust: true,
      exitCode: 0,
      status: "exited",
    });
    expect(t.pendingSessionId).toBeUndefined();
    expect(t.parentThreadId).toBeUndefined();
    expect(t).toMatchObject({ awaitingTrust: true, exitCode: 0, status: "exited" });
    expect(store.updateThread("thr_f", { awaitingTrust: false }).awaitingTrust).toBeUndefined();
    expect(() => store.updateThread("thr_f", { parentThreadId: "thr_f" })).toThrow(/own parent/);
  });
});

describe("agents of threads", () => {
  test("a Codex thread and its session round-trip; one that says claude reads like one that says nothing", () => {
    const thread = store.insertThread(makeThread({ id: "thr_x", agent: "codex" }));
    expect(thread.agent).toBe("codex");
    expect(store.insertThread(makeThread({ id: "thr_c", agent: "claude" }))).not.toHaveProperty("agent");
    const session = makeSession({ id: "ses_x", threadId: "thr_x", agent: "codex" });
    expect(store.upsertSession(session)).toEqual(session);
    // A later sample of the session that does not name the agent leaves it.
    expect(store.upsertSession(makeSession({ id: "ses_x", threadId: "thr_x" })).agent).toBe("codex");
    expect(store.snapshot(1).threads.map((t) => t.agent)).toEqual([undefined, undefined, "codex"]);
  });

  test("a handoff there and back keeps both sessions", () => {
    store.activateSession(makeSession());
    const handoff = { from: "claude", to: "codex", at: T0 + 5, state: "starting", sessionId: "ses_a" };
    const over = store.updateThread("thr_a", { agent: "codex", activeSessionId: null, handoff });
    expect(over).toMatchObject({ agent: "codex", handoff });
    expect(over.activeSessionId).toBeUndefined();

    store.activateSession(makeSession({ id: "ses_x", agent: "codex", startedAt: T0 + 6 }));
    expect(store.getSessionHandoff("ses_x")).toBeUndefined();
    const from = { fromSessionId: "ses_a", at: T0 + 5, head: "a".repeat(40) };
    expect(store.updateSession("ses_x", { handoff: from }).handoffFrom).toBe("ses_a");
    // Resumed later: where it came from stays.
    store.upsertSession(makeSession({ id: "ses_x", agent: "codex", source: "resume" }));
    expect(store.getSession("ses_x")?.handoffFrom).toBe("ses_a");
    expect(store.getSessionHandoff("ses_x")).toEqual(from);

    const back = store.updateThread("thr_a", { agent: "claude", activeSessionId: "ses_a", handoff: null });
    expect(back).not.toHaveProperty("agent");
    expect(back).not.toHaveProperty("handoff");
    expect(back.sessionIds.toSorted()).toEqual(["ses_a", "ses_x"]);
  });

  test("usage limits of another agent are read back from the sample, apart from Claude's", () => {
    const agentLimits = [{ usedPct: 12.5, windowMin: 300, resetsAt: T0 }];
    const sample = { threadId: "thr_a", raw: { agentLimits }, updatedAt: T0 };
    expect(store.upsertStatusline(sample).agentLimits).toEqual(agentLimits);
    expect(store.getStatusline("thr_a")).toEqual({ ...sample, agentLimits });
  });
});

describe("sessions", () => {
  test("lineage and end fields: patch, filter, and a re-upsert keeps lineage but reopens", () => {
    store.upsertSession(makeSession({ id: "ses_p" }));
    store.upsertSession(makeSession({ id: "ses_c", source: "fork", startedAt: T0 + 1 }));
    const c = store.updateSession("ses_c", {
      parentSessionId: "ses_p",
      parentVia: "fork",
      parentCandidates: ["ses_p", "ses_q"],
      forkPointMessageUuid: "u9",
      endedAt: T0 + 9,
      endReason: "other",
    });
    expect(c).toMatchObject({
      parentSessionId: "ses_p",
      parentVia: "fork",
      parentCandidates: ["ses_p", "ses_q"],
      endedAt: T0 + 9,
      endReason: "other",
    });
    expect(store.listSessions({ parentSessionId: "ses_p" }).map((s) => s.id)).toEqual(["ses_c"]);
    expect(store.listSessions({ open: true }).map((s) => s.id)).toEqual(["ses_p"]);
    expect(store.listSessions({ open: false }).map((s) => s.id)).toEqual(["ses_c"]);

    // SessionStart(resume) knows no lineage: keep it, but the session is live again.
    const again = store.upsertSession(makeSession({ id: "ses_c", source: "resume", startedAt: T0 + 20 }));
    expect(again).toMatchObject({ parentSessionId: "ses_p", parentVia: "fork", forkPointMessageUuid: "u9" });
    expect(again.endedAt).toBeUndefined();
    expect(store.updateSession("ses_c", { parentCandidates: null }).parentCandidates).toBeUndefined();
    expect(() => store.updateSession("nope", { endedAt: 1 })).toThrow(/not found/);
  });
});

describe("agents", () => {
  test("new fields, lookups by agentId / backgroundTaskId / kind, reopen", () => {
    store.upsertAgent(makeAgent({ id: "toolu_1", status: "starting", parentAgentId: "a0" }));
    store.upsertAgent(
      makeAgent({ id: "toolu_2", kind: "shell", status: "running", backgroundTaskId: "b12345678", label: "dev" }),
    );
    const a = store.updateAgent("toolu_1", {
      agentId: "a1",
      agentType: "general-purpose",
      outputPath: "/o",
      status: "running",
      turnEndedAt: T0 + 3,
    });
    expect(a).toMatchObject({ agentId: "a1", agentType: "general-purpose", parentAgentId: "a0", turnEndedAt: T0 + 3 });
    expect(store.listAgents({ agentId: "a1" }).map((x) => x.id)).toEqual(["toolu_1"]);
    expect(store.listAgents({ backgroundTaskId: "b12345678" }).map((x) => x.id)).toEqual(["toolu_2"]);
    expect(store.listAgents({ kind: "shell" }).map((x) => x.id)).toEqual(["toolu_2"]);

    const done = store.updateAgent("toolu_2", { status: "done", endedAt: T0 + 5, exitCode: 0, summary: "ok" });
    expect(done).toMatchObject({ status: "done", exitCode: 0, summary: "ok" });
    const reopened = store.updateAgent("toolu_2", { status: "running", endedAt: null, turnEndedAt: null });
    expect(reopened.endedAt).toBeUndefined();
  });

  test("markRunningAgentsInterrupted covers starting + running, optionally per session", () => {
    store.upsertAgent(makeAgent({ id: "a", status: "starting" }));
    store.upsertAgent(makeAgent({ id: "b", status: "running", sessionId: "ses_b" }));
    store.upsertAgent(makeAgent({ id: "c", status: "done" }));
    expect(store.markRunningAgentsInterrupted(T0 + 7, { sessionId: "ses_b" }).map((x) => x.id)).toEqual(["b"]);
    const rest = store.markRunningAgentsInterrupted(T0 + 8);
    expect(rest.map((x) => [x.id, x.status, x.endedAt])).toEqual([["a", "interrupted", T0 + 8]]);
    expect(store.getAgent("c")?.status).toBe("done");
  });
});

describe("permissions", () => {
  const digest = "a".repeat(64);
  beforeEach(() => {
    store.insertPermission(
      makePermission({ sessionId: "ses_a", inputDigest: digest, summary: "ls", permissionMode: "default" }),
    );
  });

  test("new fields round-trip; filters by session and expiry; correlation patch", () => {
    expect(store.getPermission("prm_a")).toMatchObject({ inputDigest: digest, expiresAt: T0 + 580_000, summary: "ls" });
    expect(store.listPermissions({ sessionId: "ses_a" })).toHaveLength(1);
    expect(store.listPermissions({ expiresBefore: T0 + 579_999 })).toHaveLength(0);
    expect(store.listPermissions({ expiresBefore: T0 + 580_000 })).toHaveLength(1);
    expect(store.updatePermission("prm_a", { toolUseId: "toolu_9" })).toMatchObject({
      toolUseId: "toolu_9",
      status: "pending",
    });
  });

  test("settlePermission is one-shot and checks thread, digest and expiry", () => {
    const now = T0 + 10;
    expect(store.settlePermission("nope", { status: "allowed", decidedBy: "remote" }, { now })).toEqual({
      ok: false,
      reason: "not_found",
    });
    const wrongThread = store.settlePermission(
      "prm_a",
      { status: "allowed", decidedBy: "remote" },
      { threadId: "thr_x", inputDigest: digest, now },
    );
    expect(wrongThread).toMatchObject({ ok: false, reason: "mismatch" });
    const wrongDigest = store.settlePermission(
      "prm_a",
      { status: "allowed", decidedBy: "remote" },
      { threadId: "thr_a", inputDigest: "b".repeat(64), now },
    );
    expect(wrongDigest).toMatchObject({ ok: false, reason: "mismatch" });

    const ok = store.settlePermission(
      "prm_a",
      { status: "denied", decidedBy: "local", message: "no" },
      { threadId: "thr_a", inputDigest: digest, now },
    );
    expect(ok).toMatchObject({
      ok: true,
      permission: { status: "denied", decidedBy: "local", message: "no", resolvedAt: now },
    });
    const twice = store.settlePermission("prm_a", { status: "allowed", decidedBy: "remote" }, { now });
    expect(twice).toMatchObject({ ok: false, reason: "not_pending" });
  });

  test("an expired record can only be settled as expired", () => {
    const late = T0 + 580_000;
    expect(store.settlePermission("prm_a", { status: "allowed", decidedBy: "remote" }, { now: late })).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(store.settlePermission("prm_a", { status: "expired", decidedBy: "daemon" }, { now: late })).toMatchObject({
      ok: true,
      permission: { status: "expired", decidedBy: "daemon" },
    });
  });
});

describe("migration v2", () => {
  test("upgrades a v1 database: reason → message, legacy permissions get an empty digest", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 1));
    db.run("INSERT INTO projects (id, name, repo_path, pinned, created_at) VALUES ('p', 'p', '/r', 0, 1)");
    db.run(
      `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
         created_at, updated_at) VALUES ('t', 'p', 't', 'task', '/w', 'b', 't', 'idle', 0, 1, 1)`,
    );
    db.run(
      `INSERT INTO permissions (id, thread_id, tool_name, tool_input, status, reason, created_at)
       VALUES ('x', 't', 'Bash', '{}', 'denied', 'old', 1)`,
    );
    expect(migrate(db, 2)).toEqual(MIGRATIONS.slice(1).map((m) => m.version));
    expect(
      db.query("SELECT message, input_digest, expires_at, awaiting_trust FROM permissions, threads").get(),
    ).toEqual({ message: "old", input_digest: "", expires_at: 0, awaiting_trust: 0 });
    db.close();
  });
});

describe("migration v3 (ADR 0003)", () => {
  test("upgrades a v2 database: projects default to repo, threads get cwd from their worktree", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 2));
    db.run("INSERT INTO projects (id, name, repo_path, pinned, created_at) VALUES ('p', 'p', '/r', 0, 1)");
    db.run(
      `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
         created_at, updated_at) VALUES ('t', 'p', 't', 'task', '/w', 'b', 't', 'idle', 0, 1, 1)`,
    );
    expect(migrate(db, 2)).toEqual(MIGRATIONS.slice(2).map((m) => m.version));
    expect(db.query("SELECT kind FROM projects").get()).toEqual({ kind: "repo" });
    expect(db.query("SELECT cwd, worktree_path FROM threads").get()).toEqual({ cwd: "/w", worktree_path: "/w" });
    db.close();
  });
});

describe("migration v4 (terminal threads)", () => {
  test("existing threads get claudeRunning false; the flag round-trips", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 3));
    db.run("INSERT INTO projects (id, name, repo_path, pinned, created_at) VALUES ('p', 'p', '/r', 0, 1)");
    db.run(
      `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
         created_at, updated_at) VALUES ('t', 'p', 't', 'task', '/w', 'b', 't', 'idle', 0, 1, 1)`,
    );
    expect(migrate(db, 2)).toEqual(MIGRATIONS.slice(3).map((m) => m.version));
    expect(db.query("SELECT claude_running FROM threads").get()).toEqual({ claude_running: 0 });
    db.close();
    store.insertThread(makeThread({ id: "thr_t", kind: "terminal" }));
    expect(store.getThread("thr_t")?.claudeRunning).toBeUndefined();
    expect(store.updateThread("thr_t", { claudeRunning: true }).claudeRunning).toBe(true);
    expect(store.updateThread("thr_t", { claudeRunning: false }).claudeRunning).toBeUndefined();
  });

  test("openElsewhere round-trips as JSON and clears with null", () => {
    store.insertThread(makeThread({ id: "thr_e" }));
    const away = { pid: 42, pids: [42], sessionId: "s", app: "Warp", tty: "ttys003", duplicate: false, since: T0 };
    expect(store.updateThread("thr_e", { openElsewhere: away }).openElsewhere).toEqual(away);
    expect(store.getThread("thr_e")?.openElsewhere).toEqual(away);
    expect(store.updateThread("thr_e", { openElsewhere: null }).openElsewhere).toBeUndefined();
  });

  test("pendingInput round-trips as JSON and clears with null", () => {
    store.insertThread(makeThread({ id: "thr_p" }));
    const note = { kind: "terminal" as const, text: "Bash: ls", toolName: "Bash", since: T0 };
    expect(store.updateThread("thr_p", { pendingInput: note }).pendingInput).toEqual(note);
    expect(store.getThread("thr_p")?.pendingInput).toEqual(note);
    expect(store.updateThread("thr_p", { pendingInput: null }).pendingInput).toBeUndefined();
  });

  test("icon round-trips as JSON and clears with null", () => {
    store.insertThread(makeThread({ id: "thr_i" }));
    expect(store.getThread("thr_i")?.icon).toBeUndefined();
    const icon = { kind: "auth", setBy: "user" as const };
    expect(store.updateThread("thr_i", { icon }).icon).toEqual(icon);
    expect(store.getThread("thr_i")?.icon).toEqual(icon);
    expect(store.updateThread("thr_i", { icon: null }).icon).toBeUndefined();
  });
});

describe("workspace projects and threads (ADR 0003)", () => {
  test("kind round-trips; a workspace thread has a cwd and no worktree or branch", () => {
    store.insertProject(makeProject({ id: "prj_w", repoPath: "/acme", kind: "workspace" }));
    expect(store.getProject("prj_w")?.kind).toBe("workspace");
    const { worktreePath: _w, branch: _b, ...base } = makeThread({ id: "thr_w", projectId: "prj_w" });
    const inserted = store.insertThread({ ...base, cwd: "/acme" });
    expect(inserted.cwd).toBe("/acme");
    expect(inserted.worktreePath).toBeUndefined();
    expect(inserted.branch).toBeUndefined();
    expect(store.listThreads({ projectId: "prj_w" })).toEqual([inserted]);
    // No directory at all is refused.
    const { cwd: _c, ...nowhere } = base;
    expect(() => store.insertThread({ ...nowhere, id: "thr_x" })).toThrow(/cwd/);
  });

  test("lane owners: sticky first owner, listed in order, cascade with the thread", () => {
    store.insertThread(makeThread({ id: "thr_b" }));
    expect(store.setLaneOwner("/acme/.worktrees/a", "thr_a", T0 + 1)).toBe(true);
    expect(store.setLaneOwner("/acme/.worktrees/a", "thr_b", T0 + 2)).toBe(false);
    expect(store.setLaneOwner("/acme/.worktrees/b", "thr_b", T0 + 3)).toBe(true);
    expect(store.listLaneOwners()).toEqual([
      { worktreePath: "/acme/.worktrees/a", threadId: "thr_a" },
      { worktreePath: "/acme/.worktrees/b", threadId: "thr_b" },
    ]);
    store.deleteThread("thr_b");
    expect(store.listLaneOwners()).toEqual([{ worktreePath: "/acme/.worktrees/a", threadId: "thr_a" }]);
    expect(store.deleteLaneOwner("/acme/.worktrees/a")).toBe(true);
    expect(store.listLaneOwners()).toEqual([]);
    expect(() => store.setLaneOwner("/x", "thr_missing", T0)).toThrow();
  });
});
