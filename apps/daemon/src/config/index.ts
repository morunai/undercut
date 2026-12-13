import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_PORT } from "@ccx/protocol";
import { CcxError } from "../errors";
import { type BindDetection, LOOPBACK_V4, resolveBindAddresses } from "./bind";
import { ensureToken } from "./token";

export { assertAllowedBindAddress, isAllowedBindAddress, isTailscaleIPv4, resolveBindAddresses } from "./bind";
export { ensureToken, generateToken } from "./token";

/** Production tmux session name (SPEC §4.1). */
export const TMUX_SESSION = "ccx";

export type EnvSource = Readonly<Record<string, string | undefined>>;

/** Paths and settings derived from the environment alone (no I/O). */
export interface Paths {
  /** $CCX_HOME, default $HOME/.ccx */
  home: string;
  tokenPath: string;
  dbPath: string;
  /** Stop-hook exports: $CCX_HOME/exports/<threadId>/<ts>.md */
  exportsDir: string;
  logsDir: string;
}

export interface Config extends Paths {
  /** CCX_PORT, default 47800 */
  port: number;
  /** Bearer token from $CCX_HOME/token (created 0600 on first run). */
  token: string;
  /** 127.0.0.1 [+ Tailscale IPv4]. Never 0.0.0.0 / ::. */
  bindAddresses: string[];
  /** URL hooks/MCP use to reach the daemon (CCX_DAEMON_URL in the claude env). Always loopback. */
  daemonUrl: string;
  tmux: {
    /** CCX_TMUX_SOCKET (tmux -L); undefined = default server so `tmux attach -t ccx` works. */
    socket?: string;
    sessionName: string;
  };
  /** CCX_CLAUDE_BIN, default "claude". Tests point this at a fake script. */
  claudeBin: string;
  /**
   * CCX_WORKTREE_ROOT (absolute): worktrees go to `<root>/<repo-name>/<slug>`. Unset = the default
   * `<repo>/../.ccx-worktrees/<repo-name>/<slug>` (git/worktrees.ts defaultWorktreePath).
   */
  worktreeRoot?: string;
}

export function resolvePaths(env: EnvSource = process.env): Paths {
  const home = resolve(env.CCX_HOME || join(env.HOME || homedir(), ".ccx"));
  return {
    home,
    tokenPath: join(home, "token"),
    dbPath: join(home, "ccx.db"),
    exportsDir: join(home, "exports"),
    logsDir: join(home, "logs"),
  };
}

export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CcxError("bad_request", `CCX_PORT must be an integer in 1..65535, got "${raw}"`);
  }
  return port;
}

export interface LoadConfigOptions {
  env?: EnvSource;
  /** Override Tailscale detection (tests). Default: enabled unless CCX_TAILSCALE=off. */
  bind?: Partial<BindDetection>;
}

/** Resolve configuration, creating $CCX_HOME (0700) and the token file (0600) if needed. */
export async function loadConfig(opts: LoadConfigOptions = {}): Promise<Config> {
  const env = opts.env ?? process.env;
  const paths = resolvePaths(env);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const port = parsePort(env.CCX_PORT);
  const worktreeRoot = env.CCX_WORKTREE_ROOT || undefined;
  if (worktreeRoot !== undefined && !isAbsolute(worktreeRoot)) {
    throw new CcxError("bad_request", `CCX_WORKTREE_ROOT must be an absolute path, got "${worktreeRoot}"`);
  }
  const bindAddresses = await resolveBindAddresses({ tailscale: env.CCX_TAILSCALE !== "off", ...opts.bind });
  return {
    ...paths,
    port,
    token: ensureToken(paths.tokenPath),
    bindAddresses,
    daemonUrl: `http://${LOOPBACK_V4}:${port}`,
    tmux: { socket: env.CCX_TMUX_SOCKET || undefined, sessionName: TMUX_SESSION },
    claudeBin: env.CCX_CLAUDE_BIN || "claude",
    ...(worktreeRoot ? { worktreeRoot } : {}),
  };
}
