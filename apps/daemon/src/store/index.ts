/**
 * Store (src/interfaces.ts) — SQLite via bun:sqlite.
 *
 * - Factory: `createStore({ path, clock })`; `path: ":memory:"` works for tests.
 * - WAL, synchronous=NORMAL, foreign keys on, busy_timeout 5s; file created 0600 in a 0700 dir.
 * - Forward-only migrations (migrations.ts), recorded in `schema_migrations` + PRAGMA user_version.
 * - JSON columns for Statusline.raw and PermissionRequest.toolInput; Thread.sessionIds derived from sessions.
 */
export type {
  AgentFilter,
  AgentPatch,
  PermissionFilter,
  PermissionPatch,
  ProjectPatch,
  Store,
  StoreOptions,
  ThreadFilter,
  ThreadPatch,
} from "../interfaces";
export { latestVersion, MIGRATIONS, type Migration, migrate, schemaVersion } from "./migrations";
export { createStore, type DeviceQueries, type SqliteStore, type ThreadQueries } from "./sqlite";
export { buildThreadTree, flattenThreadTree, type ThreadNode } from "./tree";
