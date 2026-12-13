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
