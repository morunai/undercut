import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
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

  test("v7 worktree-ownership: only managed threads in ccx's worktree location own theirs", () => {
    const db = new Database(":memory:");
    migrate(db, 1, MIGRATIONS.slice(0, 6));
    db.run("INSERT INTO projects (id, name, repo_path, created_at, pinned) VALUES ('prj_1', 'p', '/r/app', 1, 0)");
    const insert = (id: string, wt: string, branch: string, unmanaged: number) =>
      db.run(
        `INSERT INTO threads (id, project_id, title, kind, worktree_path, branch, tmux_window, status, pinned,
           created_at, updated_at, unmanaged) VALUES (?, 'prj_1', 't', 'task', ?, ?, ?, 'idle', 0, 1, 1, ?)`,
        [id, wt, branch, id, unmanaged],
      );
    insert("thr_ccx", "/r/.ccx-worktrees/app/fix-1", "ccx/fix-1", 0);
    insert("thr_repo", "/r/app", "main", 0);
    insert("thr_user", "/r/app/.worktrees/feature", "feature", 0); // adopted user worktree
    insert("thr_away", "/r/.ccx-worktrees/app/x", "x", 1);
    migrate(db, 2);
    expect(db.query("SELECT id, owns_worktree AS w, owns_branch AS b FROM threads ORDER BY id").all()).toEqual([
      { id: "thr_away", w: 0, b: 0 },
      { id: "thr_ccx", w: 1, b: 1 },
      { id: "thr_repo", w: 0, b: 0 },
      { id: "thr_user", w: 0, b: 0 },
    ]);
    db.close();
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
