import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import { createStore, latestVersion, MIGRATIONS, type Migration, migrate, schemaVersion } from "./index";

describe("migrations", () => {
  test("versions are 1..n without gaps", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
  });

  test("fresh db migrates to latest and records each step; rerun is a no-op", () => {
    const db = new Database(":memory:");
    expect(migrate(db, 123)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(schemaVersion(db)).toBe(latestVersion());
    expect(db.query("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all()).toEqual(
      MIGRATIONS.map((m) => ({ version: m.version, name: m.name, applied_at: 123 })),
    );
    expect(migrate(db, 456)).toEqual([]);
    db.close();
  });

  test("v6 fork-nesting: existing forks remember their origin; nothing is detached", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 5));
    db.run("INSERT INTO projects (id, name, repo_path, created_at, pinned) VALUES ('prj_1', 'p', '/r', 1, 0)");
    const insert = (id: string, kind: string, parent: string | null) =>
      db.run(
        `INSERT INTO threads (id, project_id, title, kind, parent_thread_id, worktree_path, branch, tmux_window,
           status, pinned, created_at, updated_at) VALUES (?, 'prj_1', 't', ?, ?, '/r', 'main', ?, 'idle', 0, 1, 1)`,
        [id, kind, parent, id],
      );
    insert("thr_a", "task", null);
    insert("thr_b", "fork", "thr_a");
    migrate(db, 2);
    expect(
      db.query("SELECT id, forked_from_thread_id AS f, user_detached AS d FROM threads ORDER BY id").all(),
    ).toEqual([
      { id: "thr_a", f: null, d: 0 },
      { id: "thr_b", f: "thr_a", d: 0 },
    ]);
    db.close();
  });

  test("before the first change of an older file there is a copy of it, private, and only the newest", () => {
    const dir = tempDir("copy-");
    const path = join(dir, "ccx.db");
    const latest = latestVersion();
    const older = (version: number) => {
      const db = new Database(path, { create: true });
      migrate(db, 1, MIGRATIONS.slice(0, version));
      db.run("CREATE TABLE mine (word TEXT)");
      db.run("INSERT INTO mine VALUES ('kept')");
      db.close();
    };
    const open = () => createStore({ path, clock: new ManualClock(1) }).close();
    const copies = () => readdirSync(dir).filter((f) => f.startsWith("ccx.db.v"));
    open(); // a new file has nothing to go back to
    expect(copies()).toEqual([]);
    for (const version of [latest - 2, latest - 1]) {
      for (const f of ["", "-wal", "-shm"]) rmSync(`${path}${f}`, { force: true });
      older(version);
      open();
      open();
      expect(copies()).toEqual([`ccx.db.v${version}`]);
      const copy = join(dir, `ccx.db.v${version}`);
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      const db = new Database(copy, { readonly: true });
      expect(schemaVersion(db)).toBe(version);
      expect(db.query("SELECT word FROM mine").get()).toEqual({ word: "kept" });
      db.close();
    }
  });

  const ID = (suffix: string) => `thr_01jz${"0".repeat(16)}${suffix}`; // 26 characters after thr_

  function v6WithThreads(db: Database) {
    migrate(db, 1, MIGRATIONS.slice(0, 6));
    db.run("INSERT INTO projects (id, name, repo_path, created_at, pinned) VALUES ('prj_1', 'p', '/r/app', 1, 0)");
    const insert = (id: string, wt: string, branch: string, unmanaged: number) =>
      db.run(
        `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
           created_at, updated_at, unmanaged) VALUES (?, 'prj_1', 't', 'task', ?, ?, ?, 'idle', 0, 1, 1, ?)`,
        [id, wt, branch, id, unmanaged],
      );
    // ccx made it: folder `<slug>-<id6>`, branch `ccx/<folder>`.
    insert(ID("aaaaaa"), "/r/.ccx-worktrees/app/fix-cart-aaaaaa", "ccx/fix-cart-aaaaaa", 0);
    // ccx made the folder, the caller chose the branch: the branch is not provably ccx's.
    insert(ID("bbbbbb"), "/r/.ccx-worktrees/app/feat-bbbbbb", "feature/x", 0);
    insert(ID("cccccc"), "/r/app", "main", 0); // the repository itself
    // A user's own checkout in ccx's folder, later adopted: no id evidence.
    insert(ID("dddddd"), "/r/.ccx-worktrees/app/manual", "manual", 0);
    insert(ID("eeeeee"), "/r/app/.worktrees/feature", "feature", 0); // adopted user worktree elsewhere
    insert(ID("ffffff"), "/r/.ccx-worktrees/app/x-ffffff", "ccx/x-ffffff", 1); // unmanaged
    return [
      { id: ID("aaaaaa"), w: 1, b: 1 },
      { id: ID("bbbbbb"), w: 1, b: 0 },
      { id: ID("cccccc"), w: 0, b: 0 },
      { id: ID("dddddd"), w: 0, b: 0 },
      { id: ID("eeeeee"), w: 0, b: 0 },
      { id: ID("ffffff"), w: 0, b: 0 },
    ];
  }
  const owns = (db: Database) =>
    db.query("SELECT id, owns_worktree AS w, owns_branch AS b FROM threads ORDER BY id").all();

  test("v7 worktree-ownership: only names that carry the thread id prove ccx made the worktree / branch", () => {
    const db = new Database(":memory:");
    const expected = v6WithThreads(db);
    migrate(db, 2);
    expect(owns(db)).toEqual(expected);
    db.close();
  });

  test("v8 re-derives ownership that the first v7 inferred from the folder location", () => {
    const db = new Database(":memory:");
    const expected = v6WithThreads(db);
    // The v7 shipped before: everything under .ccx-worktrees/ owned.
    const oldV7: Migration = {
      version: 7,
      name: "worktree-ownership",
      sql: `ALTER TABLE threads ADD COLUMN owns_worktree INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN owns_branch INTEGER NOT NULL DEFAULT 0;
UPDATE threads SET owns_worktree = 1, owns_branch = CASE WHEN branch != '' THEN 1 ELSE 0 END
  WHERE unmanaged = 0 AND worktree_path LIKE '%/.ccx-worktrees/%';`,
    };
    migrate(db, 5, [...MIGRATIONS.slice(0, 6), oldV7]);
    expect(owns(db)).toContainEqual({ id: ID("dddddd"), w: 1, b: 1 }); // the bug
    // A thread ccx created after v7 (positive ownership) is left alone, whatever its name.
    db.run(
      `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
         created_at, updated_at, unmanaged, owns_worktree, owns_branch)
       VALUES ('thr_new', 'prj_1', 't', 'fork', '/r/.ccx-worktrees/app/fix-cart-aaaaaa', 'ccx/fix-cart-aaaaaa',
         'thr_new', 'idle', 0, 9, 9, 0, 1, 1)`,
    );
    migrate(db, 10);
    expect(owns(db)).toEqual([...expected, { id: "thr_new", w: 1, b: 1 }]);
    db.close();
  });

  test("v13 branch-ownership-record: owned rows record their branch; ownsBranch follows the checked-out branch", () => {
    const path = join(tempDir("mig13-"), "ccx.db");
    const db = new Database(path);
    const expected = v6WithThreads(db);
    migrate(db, 2, MIGRATIONS.slice(0, 12));
    migrate(db, 3);
    expect(
      db.query("SELECT id, owned_branch AS o, owned_branch_origin AS c FROM threads WHERE owns_branch = 1").all(),
    ).toEqual([{ id: ID("aaaaaa"), o: "ccx/fix-cart-aaaaaa", c: null }]);
    expect(expected[0]).toMatchObject({ b: 1 });
    db.close();
    const store = createStore({ path, clock: new ManualClock(5) });
    expect(store.getThread(ID("aaaaaa"))).toMatchObject({ branch: "ccx/fix-cart-aaaaaa", ownsBranch: true });
    expect(store.getBranchRecord(ID("aaaaaa"))).toEqual({ branch: "ccx/fix-cart-aaaaaa" });
    expect(store.getBranchRecord(ID("bbbbbb"))).toBeUndefined();
    // Switched to another branch: not owned while it is checked out; renamed (record moved): owned again.
    expect(store.updateThread(ID("aaaaaa"), { branch: "other" }).ownsBranch).toBeUndefined();
    expect(store.updateThread(ID("aaaaaa"), { ownedBranch: "other" }).ownsBranch).toBe(true);
    // Handing over (ownsBranch: true without a name) records the heir's current branch.
    expect(store.updateThread(ID("bbbbbb"), { ownsBranch: true }).ownsBranch).toBe(true);
    expect(store.getBranchRecord(ID("bbbbbb"))).toEqual({ branch: "feature/x" });
    store.close();
  });

  test("v14 thread-groups: existing threads are ungrouped; groups go with their project", () => {
    const path = join(tempDir("mig14-"), "ccx.db");
    const db = new Database(path);
    v6WithThreads(db);
    migrate(db, 2, MIGRATIONS.slice(0, 13));
    migrate(db, 3);
    expect(db.query("SELECT count(*) AS c FROM threads WHERE group_id IS NOT NULL").get()).toEqual({ c: 0 });
    db.close();
    const store = createStore({ path, clock: new ManualClock(5) });
    expect(store.getThread(ID("aaaaaa"))?.groupId).toBeUndefined();
    store.insertGroup({
      id: "grp_1",
      projectId: "prj_1",
      name: "G",
      color: "blue",
      order: 0,
      collapsed: false,
      createdAt: 5,
    });
    expect(store.setThreadGroup(ID("aaaaaa"), "grp_1")).toHaveLength(1);
    for (const t of store.listThreads()) store.deleteThread(t.id);
    store.deleteProject("prj_1");
    expect(store.listGroups()).toEqual([]);
    store.close();
  });

  test("v15 child-terminals: no terminals, no ports; terminals go with their thread", () => {
    const path = join(tempDir("mig15-"), "ccx.db");
    const db = new Database(path);
    v6WithThreads(db);
    migrate(db, 2, MIGRATIONS.slice(0, 14));
    migrate(db, 3);
    db.close();
    const store = createStore({ path, clock: new ManualClock(5) });
    expect(store.getThread(ID("aaaaaa"))?.ports).toBeUndefined();
    store.insertTerminal({ id: "trm_1", threadId: ID("aaaaaa"), title: "sh", cwd: "/r", ports: [3000], createdAt: 5 });
    expect(store.updateThread(ID("aaaaaa"), { ports: [3000, 5173] }).ports).toEqual([3000, 5173]);
    expect(store.updateTerminal("trm_1", { command: "pnpm dev", exited: true })).toMatchObject({
      command: "pnpm dev",
      exited: true,
      ports: [3000],
    });
    expect(store.snapshot(1).terminals?.map((t) => t.id)).toEqual(["trm_1"]);
    store.deleteThread(ID("aaaaaa"));
    expect(store.listTerminals()).toEqual([]);
    store.close();
  });

  test("v9 fork-source-session: a fork remembers its own session's parent, else its origin thread's session", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 8));
    db.run("INSERT INTO projects (id, name, repo_path, created_at, pinned) VALUES ('prj_1', 'p', '/r', 1, 0)");
    const insert = (id: string, kind: string, parent: string | null, active: string | null, pending: string | null) =>
      db.run(
        `INSERT INTO threads (id, project_id, title, kind, parent_thread_id, forked_from_thread_id, worktree_path,
           branch, tmux_window, status, pinned, created_at, updated_at, active_session_id, pending_session_id)
         VALUES (?, 'prj_1', 't', ?, ?, ?, '/r', 'main', ?, 'idle', 0, 1, 1, ?, ?)`,
        [id, kind, parent, parent, id, active, pending],
      );
    insert("thr_a", "task", null, "sa", null);
    insert("thr_b", "fork", "thr_a", "sb", null);
    insert("thr_c", "fork", "thr_a", null, "pc");
    db.run(
      `INSERT INTO sessions (id, thread_id, transcript_path, cwd, started_at, source, parent_session_id)
       VALUES ('sb', 'thr_b', '', '', 1, 'fork', 'sa-old')`,
    );
    migrate(db, 2);
    expect(db.query("SELECT id, forked_from_session_id AS s FROM threads ORDER BY id").all()).toEqual([
      { id: "thr_a", s: null },
      { id: "thr_b", s: "sa-old" },
      { id: "thr_c", s: "sa" },
    ]);
    db.close();
  });

  test("v21 thread-agent: every thread and session so far is Claude's and reads as before", () => {
    const path = join(tempDir("mig21-"), "ccx.db");
    const db = new Database(path);
    migrate(db, 1, MIGRATIONS.slice(0, 20));
    db.run("INSERT INTO projects (id, name, repo_path, created_at, pinned) VALUES ('prj_1', 'p', '/r', 1, 0)");
    db.run(
      `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
         created_at, updated_at, active_session_id, cwd) VALUES
         ('thr_a', 'prj_1', 't', 'task', '/r', 'main', 'thr_a', 'dormant', 1, 1, 2, 'sa', '/r')`,
    );
    db.run(
      `INSERT INTO sessions (id, thread_id, transcript_path, cwd, started_at, source, has_messages)
       VALUES ('sa', 'thr_a', '/c/sa.jsonl', '/r', 1, 'startup', 1)`,
    );
    expect(migrate(db, 3)[0]).toBe(21);
    expect(db.query("SELECT agent, handoff FROM threads").all()).toEqual([{ agent: "claude", handoff: null }]);
    expect(db.query("SELECT agent, handoff FROM sessions").all()).toEqual([{ agent: "claude", handoff: null }]);
    db.close();
    const store = createStore({ path, clock: new ManualClock(5) });
    const thread = store.getThread("thr_a");
    expect(thread).toMatchObject({ status: "dormant", activeSessionId: "sa", updatedAt: 2, resumable: true });
    for (const key of ["agent", "handoff"]) expect(thread).not.toHaveProperty(key);
    expect(store.getSession("sa")).toEqual({
      id: "sa",
      threadId: "thr_a",
      transcriptPath: "/c/sa.jsonl",
      cwd: "/r",
      startedAt: 1,
      source: "startup",
      hasMessages: true,
    });
    store.close();
  });

  test("applies only pending migrations, in order", () => {
    const db = new Database(":memory:");
    const v2: Migration[] = [
      ...MIGRATIONS,
      { version: MIGRATIONS.length + 1, name: "extra", sql: "ALTER TABLE projects ADD COLUMN color TEXT;" },
    ];
    migrate(db, 1);
    expect(migrate(db, 2, v2)).toEqual([MIGRATIONS.length + 1]);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length + 1);
    db.close();
  });

  test("a failing migration rolls back entirely and leaves the version unchanged", () => {
    const db = new Database(":memory:");
    migrate(db, 1);
    const before = schemaVersion(db);
    const broken: Migration[] = [
      ...MIGRATIONS,
      { version: before + 1, name: "broken", sql: "CREATE TABLE half (x INTEGER); SELECT * FROM no_such_table;" },
    ];
    expect(() => migrate(db, 2, broken)).toThrow();
    expect(schemaVersion(db)).toBe(before);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeNull();
    db.close();
  });

  test("rejects gaps and refuses databases from a newer build", () => {
    const db = new Database(":memory:");
    expect(() => migrate(db, 1, [{ version: 2, name: "gap", sql: "" }])).toThrow(/without gaps/);
    db.run("PRAGMA user_version = 999");
    let err: unknown;
    try {
      migrate(db, 1);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("conflict");
    db.close();
  });

  test("createStore on a newer-schema file fails and leaves it untouched", () => {
    const path = join(tempDir("mig-"), "ccx.db");
    const db = new Database(path);
    db.run("PRAGMA user_version = 999");
    db.close();
    expect(() => createStore({ path, clock: new ManualClock() })).toThrow(/newer than this build/);
    const again = new Database(path);
    expect(schemaVersion(again)).toBe(999);
    again.close();
  });
});
