/**
 * Forward-only schema migrations. Rules:
 * - Never edit or reorder a migration that has shipped; append a new one instead.
 * - Versions are 1..n with no gaps; each runs in its own IMMEDIATE transaction.
 * - Applied versions are recorded in `schema_migrations` and mirrored in PRAGMA user_version.
 *
 * Design notes (v1):
 * - Enum columns (kind/status/source) have no CHECK constraints: the protocol schema validates them,
 *   and SQLite cannot alter a CHECK without rebuilding the table, which would make adding an enum
 *   value a migration.
 * - Thread.sessionIds is not stored; it is derived from `sessions` rows so it can never drift.
 * - `threads.active_session_id` has no foreign key: SessionStart may name a session before its row
 *   exists, and sessions may be re-attributed between threads (TODO(M0): fork detection).
 * - `agents.session_id` has no foreign key for the same reason (PreToolUse can race SessionStart).
 * - Deleting a thread cascades to its sessions, agents, permissions and statusline; child forks
 *   keep existing with parent_thread_id set to NULL (ThreadService decides whether to delete them).
 */
import type { Database } from "bun:sqlite";
import { CcxError } from "../errors";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Evidence that ccx created a thread's worktree (store migrations 7/8; never the folder's location alone): ccx names
 * the folder `<slug>-<last 6 characters of the thread id>` (threads/service.ts) and, unless the caller chose a
 * branch, the branch `ccx/<that folder name>`. A user's checkout, or a folder a session was adopted into, does not
 * carry the thread's id, so it stays not owned (kept on delete).
 */
const OWNS_WORKTREE = `unmanaged = 0 AND worktree_path GLOB ('*/*-' || substr(id, -6))
  AND worktree_path != COALESCE((SELECT repo_path FROM projects WHERE projects.id = threads.project_id), '')`;
const OWNS_BRANCH = `${OWNS_WORKTREE} AND branch GLOB 'ccx/[a-z0-9]*' AND NOT substr(branch, 5) GLOB '*[^a-z0-9-]*'
  AND worktree_path GLOB ('*/' || substr(branch, 5))`;
const OWNERSHIP_UPDATE = `owns_worktree = CASE WHEN ${OWNS_WORKTREE} THEN 1 ELSE 0 END,
  owns_branch = CASE WHEN ${OWNS_BRANCH} THEN 1 ELSE 0 END`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial",
    sql: `
CREATE TABLE projects (
  id         TEXT PRIMARY KEY NOT NULL,
  name       TEXT NOT NULL,
  repo_path  TEXT NOT NULL UNIQUE,
  pinned     INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE threads (
  id                      TEXT PRIMARY KEY NOT NULL,
  project_id              TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  title                   TEXT NOT NULL,
  kind                    TEXT NOT NULL,
  parent_thread_id        TEXT REFERENCES threads(id) ON DELETE SET NULL,
  fork_point_message_uuid TEXT,
  worktree_path           TEXT NOT NULL,
  branch                  TEXT NOT NULL,
  tmux_window             TEXT NOT NULL,
  status                  TEXT NOT NULL,
  status_note             TEXT,
  active_session_id       TEXT,
  pinned                  INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
) STRICT;
CREATE INDEX threads_project ON threads (project_id, created_at, id);
CREATE INDEX threads_parent ON threads (parent_thread_id, created_at, id);
CREATE INDEX threads_status ON threads (status);

CREATE TABLE sessions (
  id              TEXT PRIMARY KEY NOT NULL,
  thread_id       TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  transcript_path TEXT NOT NULL,
  cwd             TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  source          TEXT NOT NULL
) STRICT;
CREATE INDEX sessions_thread ON sessions (thread_id, started_at, id);

CREATE TABLE agents (
  id              TEXT PRIMARY KEY NOT NULL,
  thread_id       TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL,
  kind            TEXT NOT NULL,
  label           TEXT NOT NULL,
  status          TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  transcript_path TEXT
) STRICT;
CREATE INDEX agents_thread ON agents (thread_id, started_at, id);
CREATE INDEX agents_session ON agents (session_id);
CREATE INDEX agents_status ON agents (status);

CREATE TABLE permissions (
  id          TEXT PRIMARY KEY NOT NULL,
  thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  session_id  TEXT,
  tool_name   TEXT NOT NULL,
  tool_input  TEXT NOT NULL CHECK (json_valid(tool_input)),
  status      TEXT NOT NULL,
  reason      TEXT,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;
CREATE INDEX permissions_thread ON permissions (thread_id, created_at, id);
CREATE INDEX permissions_status ON permissions (status, created_at, id);

CREATE TABLE statuslines (
  thread_id      TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  model          TEXT,
  cost_usd       REAL,
  context_pct    REAL,
  context_tokens INTEGER,
  limit_5h_pct   REAL,
  limit_7d_pct   REAL,
  raw            TEXT NOT NULL CHECK (json_valid(raw)),
  updated_at     INTEGER NOT NULL
) STRICT;
`,
  },
  {
    version: 2,
    name: "adr-0001-0002-contract",
    // ADR 0001 (D4, D5/D6, D8, D17-D21, D27/D28, Q8, Q9, Q12, Q16) and 0002 D15 fields. Existing
    // permission rows predate inputDigest/expiresAt: they get an empty digest and expire at once.
    sql: `
ALTER TABLE threads ADD COLUMN pending_session_id TEXT;
ALTER TABLE threads ADD COLUMN fork_point_message_index INTEGER;
ALTER TABLE threads ADD COLUMN tmux_window_id TEXT;
ALTER TABLE threads ADD COLUMN tmux_pane_id TEXT;
ALTER TABLE threads ADD COLUMN exit_code INTEGER;
ALTER TABLE threads ADD COLUMN permission_mode TEXT;
ALTER TABLE threads ADD COLUMN awaiting_trust INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_trust IN (0, 1));
ALTER TABLE threads ADD COLUMN unmanaged INTEGER NOT NULL DEFAULT 0 CHECK (unmanaged IN (0, 1));
ALTER TABLE threads ADD COLUMN spawned_by TEXT;
CREATE INDEX threads_pane ON threads (tmux_pane_id);
CREATE INDEX threads_pending_session ON threads (pending_session_id);

ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;
ALTER TABLE sessions ADD COLUMN parent_via TEXT;
ALTER TABLE sessions ADD COLUMN parent_candidates TEXT CHECK (parent_candidates IS NULL OR json_valid(parent_candidates));
ALTER TABLE sessions ADD COLUMN fork_point_message_uuid TEXT;
ALTER TABLE sessions ADD COLUMN ended_at INTEGER;
ALTER TABLE sessions ADD COLUMN end_reason TEXT;
CREATE INDEX sessions_parent ON sessions (parent_session_id);

ALTER TABLE agents ADD COLUMN agent_id TEXT;
ALTER TABLE agents ADD COLUMN background_task_id TEXT;
ALTER TABLE agents ADD COLUMN parent_agent_id TEXT;
ALTER TABLE agents ADD COLUMN agent_type TEXT;
ALTER TABLE agents ADD COLUMN output_path TEXT;
ALTER TABLE agents ADD COLUMN summary TEXT;
ALTER TABLE agents ADD COLUMN exit_code INTEGER;
ALTER TABLE agents ADD COLUMN turn_ended_at INTEGER;
CREATE INDEX agents_agent_id ON agents (agent_id);
CREATE INDEX agents_background_task ON agents (background_task_id);

ALTER TABLE permissions RENAME COLUMN reason TO message;
ALTER TABLE permissions ADD COLUMN input_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE permissions ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE permissions ADD COLUMN summary TEXT;
ALTER TABLE permissions ADD COLUMN tool_use_id TEXT;
ALTER TABLE permissions ADD COLUMN permission_mode TEXT;
ALTER TABLE permissions ADD COLUMN decided_by TEXT;
CREATE INDEX permissions_session ON permissions (session_id, status);
`,
  },
  {
    version: 3,
    name: "adr-0003-workspace-projects",
    // ADR 0003: project kind, the directory claude runs in (back-filled from the worktree), and lane attribution.
    // worktree_path / branch stay NOT NULL (no table rebuild): '' means absent (workspace threads).
    sql: `
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'repo';
ALTER TABLE threads ADD COLUMN cwd TEXT;
UPDATE threads SET cwd = worktree_path WHERE cwd IS NULL;

CREATE TABLE lane_owners (
  worktree_path TEXT PRIMARY KEY NOT NULL,
  thread_id     TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  attributed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX lane_owners_thread ON lane_owners (thread_id);
`,
  },
  {
    version: 4,
    name: "terminal-threads",
    // `terminal` threads: whether a claude started in the shell is running (Thread.claudeRunning).
    sql: `
ALTER TABLE threads ADD COLUMN claude_running INTEGER NOT NULL DEFAULT 0 CHECK (claude_running IN (0, 1));
`,
  },
  {
    version: 5,
    name: "open-elsewhere",
    // Thread.openElsewhere (JSON): the session is also open in a terminal outside ccx (take over).
    sql: `
ALTER TABLE threads ADD COLUMN open_elsewhere TEXT;
`,
  },
  {
    version: 6,
    name: "fork-nesting",
    // Thread.forkedFromThreadId (fork history, kept when the fork is moved in the tree) and Thread.userDetached
    // (the user moved it to the top level: auto-detection never nests it again).
    sql: `
ALTER TABLE threads ADD COLUMN forked_from_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL;
ALTER TABLE threads ADD COLUMN user_detached INTEGER NOT NULL DEFAULT 0;
UPDATE threads SET forked_from_thread_id = parent_thread_id WHERE kind = 'fork';
`,
  },
  {
    version: 7,
    name: "worktree-ownership",
    // Thread.ownsWorktree / ownsBranch: positive evidence that ccx created them (deletion removes nothing else).
    // Existing rows: only where the names prove it (OWNERSHIP_EVIDENCE); a folder's location alone proves nothing.
    sql: `
ALTER TABLE threads ADD COLUMN owns_worktree INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN owns_branch INTEGER NOT NULL DEFAULT 0;
UPDATE threads SET ${OWNERSHIP_UPDATE};
`,
  },
  {
    version: 8,
    name: "worktree-ownership-evidence",
    // The first v7 inferred ownership from the folder location (`…/.ccx-worktrees/…`), which also matched a
    // user's own checkout there. Rows from before v7 are re-derived from the name evidence (default: not owned).
    sql: `
UPDATE threads SET ${OWNERSHIP_UPDATE}
  WHERE created_at <= COALESCE((SELECT applied_at FROM schema_migrations WHERE version = 7), -1);
`,
  },
  {
    version: 9,
    name: "fork-source-session",
    // Thread.forkedFromSessionId: the immutable session a fork came from (re-running a fork never substitutes the
    // display parent's session). Existing forks: their own session's recorded parent, else the active session of
    // the thread they were forked from (never the thread they are nested under now).
    sql: `
ALTER TABLE threads ADD COLUMN forked_from_session_id TEXT;
UPDATE threads SET forked_from_session_id = COALESCE(
    (SELECT s.parent_session_id FROM sessions s
      WHERE s.id = COALESCE(threads.pending_session_id, threads.active_session_id)),
    (SELECT p.active_session_id FROM threads p WHERE p.id = threads.forked_from_thread_id))
  WHERE kind = 'fork';
`,
  },
  {
    version: 10,
    name: "paired-devices",
    // Pairing (docs/api-changes-2026-12.md "QA round"): per-device bearer tokens, stored as SHA-256 only.
    sql: `
CREATE TABLE devices (
  id           TEXT PRIMARY KEY NOT NULL,
  name         TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  login        TEXT,
  node         TEXT
) STRICT;
`,
  },
  {
    version: 11,
    name: "exit-and-resumable",
    // Thread.lastExit (JSON: what ended, shell or claude) and Session.hasMessages (Thread.resumable / canFork).
    sql: `
ALTER TABLE threads ADD COLUMN last_exit TEXT;
ALTER TABLE sessions ADD COLUMN has_messages INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 12,
    name: "title-source",
    // Thread.titleSource: placeholders and automatic titles may be replaced by readable ones; a user's never is.
    // Existing rows: the known placeholders count as placeholders, everything else as the user's.
    sql: `
ALTER TABLE threads ADD COLUMN title_source TEXT NOT NULL DEFAULT 'user';
UPDATE threads SET title_source = 'default'
  WHERE unmanaged = 0 AND (title IN ('New thread', 'Terminal', 'New terminal', 'New Claude thread')
    OR title GLOB 'Terminal session*' OR title GLOB 'Terminal [0-9]*' OR title GLOB 'New thread [0-9]*');
`,
  },
  {
    version: 13,
    name: "branch-ownership-record",
    // The branch ccx created for a thread, by name (kept current through renames inside its worktree, so a
    // user-chosen name counts too) and the commit it was created at. Thread.branch is what is checked out now;
    // Thread.ownsBranch = owns_branch AND owned_branch = branch. Existing rows: the owned branch is the recorded one
    // (owns_branch was only ever set from positive evidence); the creation commit is unknown (NULL).
    sql: `
ALTER TABLE threads ADD COLUMN owned_branch TEXT;
ALTER TABLE threads ADD COLUMN owned_branch_origin TEXT;
UPDATE threads SET owned_branch = branch WHERE owns_branch = 1 AND branch != '';
`,
  },
  {
    version: 14,
    name: "thread-groups",
    // User-made thread groups per project (one level). threads.group_id is kept equal to the group of the root of
    // the thread's tree by the store (forks follow their root). Deleting a group ungroups its threads; deleting a
    // project removes its groups.
    sql: `
CREATE TABLE thread_groups (
  id         TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  collapsed  INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX thread_groups_project ON thread_groups (project_id, sort_order, created_at, id);
ALTER TABLE threads ADD COLUMN group_id TEXT REFERENCES thread_groups(id) ON DELETE SET NULL;
CREATE INDEX threads_group ON threads (group_id);
`,
  },
  {
    version: 15,
    name: "child-terminals",
    // AuxTerminal: a thread's child shells (tmux windows of kind `aux`), with what the monitor last saw in them
    // (foreground command, listening ports, exited). Thread.ports: the ports of its main pane and child terminals.
    sql: `
CREATE TABLE aux_terminals (
  id         TEXT PRIMARY KEY NOT NULL,
  thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  user_title INTEGER NOT NULL DEFAULT 0 CHECK (user_title IN (0, 1)),
  cwd        TEXT NOT NULL,
  lane_id    TEXT,
  command    TEXT,
  ports      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ports)),
  exited     INTEGER NOT NULL DEFAULT 0 CHECK (exited IN (0, 1)),
  last_exit  TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX aux_terminals_thread ON aux_terminals (thread_id, created_at, id);
ALTER TABLE threads ADD COLUMN ports TEXT;
`,
  },
  {
    version: 16,
    name: "pending-input",
    // Thread.pendingInput (JSON): a dialog on the thread's terminal that only the terminal can answer.
    sql: `
ALTER TABLE threads ADD COLUMN pending_input TEXT;
`,
  },
  {
    version: 17,
    name: "dismissed-sessions",
    // Sessions the user deleted (with their thread): never rediscovered from transcripts unless new activity
    // appears after the dismissal (QA 2026-12-15 P1). Kept independently of transcripts and threads.
    sql: `
CREATE TABLE dismissed_sessions (
  session_id   TEXT PRIMARY KEY NOT NULL,
  dismissed_at INTEGER NOT NULL
) STRICT;
`,
  },
  {
    version: 18,
    name: "jobs",
    // Long operations (project removal) and their receipts, kept 24 h (jobs/service.ts). The row is the Job JSON.
    sql: `
CREATE TABLE jobs (
  id         TEXT PRIMARY KEY NOT NULL,
  state      TEXT NOT NULL,
  json       TEXT NOT NULL CHECK (json_valid(json)),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX jobs_updated ON jobs (updated_at);
`,
  },
  {
    version: 19,
    name: "thread-icon",
    // Thread.icon (JSON): the kind of work the user or Claude chose for the thread's icon. NULL: the apps derive one.
    sql: `
ALTER TABLE threads ADD COLUMN icon TEXT;
`,
  },
  {
    version: 20,
    name: "thread-unread",
    // Thread.unread (JSON): what finished in the thread and no app has shown since. NULL: nothing new.
    sql: `
ALTER TABLE threads ADD COLUMN unread TEXT;
`,
  },
  {
    version: 21,
    name: "thread-agent",
    // The coding agent of a thread and of each session: everything so far was Claude Code. threads.handoff:
    // Thread.handoff (JSON). sessions.handoff: SessionHandoff (JSON), where a handed-over session got its work from.
    sql: `
ALTER TABLE threads ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
ALTER TABLE threads ADD COLUMN handoff TEXT;
ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
ALTER TABLE sessions ADD COLUMN handoff TEXT;
`,
  },
  {
    version: 22,
    name: "agent-lineage",
    // agents.workflow: Agent.workflow (JSON).
    sql: `
ALTER TABLE agents ADD COLUMN workflow TEXT;
ALTER TABLE agents ADD COLUMN doing TEXT;
`,
  },
];

const BOOKKEEPING = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY NOT NULL,
  name       TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;`;

/** Highest version this build knows. */
export function latestVersion(migrations: readonly Migration[] = MIGRATIONS): number {
  return migrations.at(-1)?.version ?? 0;
}

/** Current schema version (0 for a fresh database). */
export function schemaVersion(db: Database): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Applies every pending migration in order. Refuses to open a database written by a newer build
 * (never downgrade silently). Returns the versions applied.
 */
export function migrate(db: Database, now: number, migrations: readonly Migration[] = MIGRATIONS): number[] {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration versions must be 1..n without gaps (got ${m.version} at ${i})`);
  });
  const latest = latestVersion(migrations);
  const current = schemaVersion(db);
  if (current > latest) {
    throw new CcxError(
      "conflict",
      `database schema v${current} is newer than this build (v${latest}); upgrade ccx instead of downgrading`,
    );
  }
  db.run(BOOKKEEPING);
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.transaction(() => {
      db.run(m.sql);
      db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [m.version, m.name, now]);
      // PRAGMA does not accept bound parameters; version is a validated integer.
      db.run(`PRAGMA user_version = ${Math.trunc(m.version)}`);
    }).immediate();
    applied.push(m.version);
  }
  return applied;
}
