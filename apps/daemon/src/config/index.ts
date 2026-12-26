import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_PORT } from "@ccx/protocol";
import { CcxError } from "../errors";
import { type BindDetection, LOOPBACK_V4, resolveBindAddresses, tailscaleFromCli } from "./bind";
import { ensureToken } from "./token";
import { parseLogins } from "./whois";

export { assertAllowedBindAddress, isAllowedBindAddress, isTailscaleIPv4, resolveBindAddresses } from "./bind";
export { ensureToken, generateToken, rotateToken } from "./token";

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
  /** CCX_CODEX_BIN, default "codex". Optional on a Mac: threads of Codex need it (agents-info.ts). */
  codexBin: string;
  /**
   * CCX_TAILSCALE_BIN (default `tailscale`; tests use a fake) and CCX_TAILSCALE_LOGINS (comma-separated logins
   * allowed on the Tailscale listener; empty = the owner of this node). ADR 0002 C2, C15.
   */
  tailscale: { bin: string; logins: string[] };
  /**
   * CCX_WORKTREE_ROOT (absolute): worktrees go to `<root>/<repo-name>/<slug>`. Unset = the default
   * `<repo>/../.ccx-worktrees/<repo-name>/<slug>` (git/worktrees.ts defaultWorktreePath).
   */
  worktreeRoot?: string;
  /**
   * CCX_BRANCH_PREFIX: prefix of the branch names ccx makes up for new worktrees (e.g. `ccx/` → `ccx/fix-login`).
   * Default none (`fix-login`).
   */
  branchPrefix?: string;
  /**
   * CCX_SYNC_SESSION_TITLE (default on; `0`, `false`, `off`, `no` turn it off): a thread's title and its Claude
   * session's name (`/rename`, what `claude --resume` lists) follow each other (threads/session-title.ts).
   */
  syncSessionTitle: boolean;
}

/** An on/off environment setting: unset or empty → `fallback`; `0`, `false`, `off`, `no` → false. */
export function envFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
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

/**
 * Origin of a loopback http URL, else undefined. Clients on this Mac send the token only there (ADR 0002 D14, as the
 * hooks and the MCP server do), even when CCX_DAEMON_URL comes from a repository's `.claude/settings.json`.
 */
export function loopbackOrigin(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const loopback = url.hostname === LOOPBACK_V4 || url.hostname === "localhost" || url.hostname === "[::1]";
  return url.protocol === "http:" && loopback && !url.username && !url.password ? url.origin : undefined;
}

export interface LoadConfigOptions {
  env?: EnvSource;
  /** Override Tailscale detection (tests). Default: enabled unless CCX_TAILSCALE=off. */
  bind?: Partial<BindDetection>;
}

/**
 * ADR 0002 C7/C8: `$CCX_HOME` holds the token, the database and the audit log. It must belong to this user (a
 * foreign owner is refused) and be private: a looser mode left by an older version or a manual mkdir is tightened
 * to 0700.
 */
export function securePrivateDir(dir: string): void {
  const st = statSync(dir);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new CcxError("internal", `${dir} is owned by another user; refusing to use it as CCX_HOME`);
  }
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** Resolve configuration, creating $CCX_HOME (0700) and the token file (0600) if needed. */
/** File in $CCX_HOME that proves ccx made the folder (uninstall --purge deletes data only where it is). */
export const HOME_MARKER = ".ccx-home";

/**
 * Create `dir` (0700) if needed and write HOME_MARKER into it, but only when ccx made the folder just now or it is
 * empty: a folder that already held files (a shared folder CCX_HOME was pointed at) never gets the marker, so the
 * marker stays evidence that the folder is ccx's own.
 */
export function ensureCcxHome(dir: string): void {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  const marker = join(dir, HOME_MARKER);
  if (existsSync(marker)) return;
  let empty = false;
  try {
    empty = readdirSync(dir).length === 0;
  } catch {
    empty = false;
  }
  if (created || empty) {
    writeFileSync(marker, "ccx data folder (see `ccx setup --uninstall --purge`)\n", { mode: 0o600 });
  }
}

export async function loadConfig(opts: LoadConfigOptions = {}): Promise<Config> {
  const env = opts.env ?? process.env;
  const paths = resolvePaths(env);
  ensureCcxHome(paths.home);
  securePrivateDir(paths.home);
  const port = parsePort(env.CCX_PORT);
  const worktreeRoot = env.CCX_WORKTREE_ROOT || undefined;
  if (worktreeRoot !== undefined && !isAbsolute(worktreeRoot)) {
    throw new CcxError("bad_request", `CCX_WORKTREE_ROOT must be an absolute path, got "${worktreeRoot}"`);
  }
  const branchPrefix = env.CCX_BRANCH_PREFIX || undefined;
  if (branchPrefix !== undefined && !isBranchPrefix(branchPrefix)) {
    throw new CcxError(
      "bad_request",
      `CCX_BRANCH_PREFIX must be a branch name prefix like "ccx/", got "${branchPrefix}"`,
    );
  }
  const tailscaleBin = env.CCX_TAILSCALE_BIN || "tailscale";
  const bindAddresses = await resolveBindAddresses({
    tailscale: env.CCX_TAILSCALE !== "off",
    cli: () => tailscaleFromCli(tailscaleBin),
    ...opts.bind,
  });
  return {
    ...paths,
    port,
    token: ensureToken(paths.tokenPath),
    bindAddresses,
    daemonUrl: `http://${LOOPBACK_V4}:${port}`,
    tmux: { socket: env.CCX_TMUX_SOCKET || undefined, sessionName: TMUX_SESSION },
    claudeBin: env.CCX_CLAUDE_BIN || "claude",
    codexBin: env.CCX_CODEX_BIN || "codex",
    syncSessionTitle: envFlag(env.CCX_SYNC_SESSION_TITLE, true),
    tailscale: { bin: tailscaleBin, logins: parseLogins(env.CCX_TAILSCALE_LOGINS) },
    ...(worktreeRoot ? { worktreeRoot } : {}),
    ...(branchPrefix ? { branchPrefix } : {}),
  };
}

/** Letters, digits, `.`, `_`, `-` and `/` between parts; no `..`, no leading `-` / `/` / `.`. */
export function isBranchPrefix(prefix: string): boolean {
  return (
    prefix.length <= 40 &&
    /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(prefix) &&
    !prefix.includes("..") &&
    !prefix.includes("//") &&
    !/\.lock(\/|$)|\/\./.test(prefix)
  );
}
