import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Runtime configuration, read once from the environment that `claude`
 * passes to this stdio server (SPEC §2, §4.5). Nothing here is validated
 * eagerly: the server must always start so Claude can see the tools, and
 * every problem is reported as a tool error at call time instead.
 */
export interface McpConfig {
  /** CCX_THREAD_ID — the thread this `claude` process belongs to. */
  threadId: string | undefined;
  /** CCX_DAEMON_URL — base URL of the ccx daemon, e.g. http://127.0.0.1:7xxx */
  daemonUrl: string | undefined;
  /** $CCX_HOME/token (default ~/.ccx/token). Read on every call, never cached in logs. */
  tokenPath: string;
  /** Timeout for quick requests (state, rename, status note). */
  timeoutMs: number;
  /** Timeout for requests that create a worktree / tmux window (spawn_thread, spawn_fork). */
  spawnTimeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_SPAWN_TIMEOUT_MS = 30_000;

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function nonEmpty(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const ccxHome = nonEmpty(env.CCX_HOME) ?? join(env.HOME || homedir(), ".ccx");
  const override = positiveInt(env.CCX_MCP_TIMEOUT_MS);
  return {
    threadId: nonEmpty(env.CCX_THREAD_ID),
    daemonUrl: nonEmpty(env.CCX_DAEMON_URL),
    tokenPath: join(ccxHome, "token"),
    timeoutMs: override ?? DEFAULT_TIMEOUT_MS,
    spawnTimeoutMs: override ?? DEFAULT_SPAWN_TIMEOUT_MS,
  };
}
