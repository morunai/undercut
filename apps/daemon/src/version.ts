/**
 * Daemon version and build id. `CCX_BUILD_ID` is replaced at bundle time by scripts/build-daemon-binary.sh
 * (`bun build --compile --define CCX_BUILD_ID=...`); from source it is `dev`. GET /v1/health reports both so the
 * macOS app can tell whether the running daemon is the one it bundles.
 */
import pkg from "../package.json";

declare const CCX_BUILD_ID: string | undefined;

export const DAEMON_VERSION: string = pkg.version;
export const DAEMON_BUILD: string = typeof CCX_BUILD_ID === "string" && CCX_BUILD_ID ? CCX_BUILD_ID : "dev";

declare const CCX_BUILD_TIME: string | undefined;

/**
 * When the binary was built (epoch ms, stamped like the build id); undefined from source. Build ids have no order: this
 * is how the app tells that a running daemon of its own version is newer than the one it ships, and leaves it alone.
 */
export const DAEMON_BUILT_AT: number | undefined = builtAt(typeof CCX_BUILD_TIME === "string" ? CCX_BUILD_TIME : "");

function builtAt(stamp: string): number | undefined {
  const at = /^\d{1,15}$/.test(stamp) ? Number(stamp) : 0;
  return at > 0 ? at : undefined;
}

/** Feature flags for clients (HealthResponse.capabilities). */
export const DAEMON_CAPABILITIES = [
  "projects.update",
  "projects.delete",
  "thread.activity",
  "threads.terminal",
  "threads.takeover",
  "setup",
  "folderAccess",
  "pairing",
  "adopt.check",
  "settings.outsideSessions",
  "pty.roles",
  "delete.preview",
  "history",
  "thread.exitState",
  "recovery.live",
  "titles.auto",
  "files",
  "titles.sessionSync",
  "branches",
  "worktrees",
  "workspace.laneDelete",
  "prerequisites",
  "groups",
  "terminals",
  "pty.autoSize",
  "thread.pendingInput",
  // QA 2026-12-15 (final): merge proof + branchTip, writers_unknown, ignoredFiles, signedIn "unknown",
  // verified recovery resumes, dismissed sessions.
  "delete.mergeProof",
  "adopt.writersUnknown",
  "delete.ignoredFiles",
  "prerequisites.signInUnknown",
  "recovery.verified",
  "jobs",
  "thread.icon",
  "transcript.partial",
  "thread.interrupt",
  "pullRequests",
  "thread.unread",
  "thread.changes",
  "thread.folder",
  "thread.model",
  "permission.answers",
  "settings.claude",
  "terminals.home",
  "thread.viewAgent",
  "agents.codex",
  "thread.handoff",
  "usage",
  "thread.waits",
] as const;
