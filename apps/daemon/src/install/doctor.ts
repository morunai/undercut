/**
 * `ccx doctor`: read-only health checks (ADR 0001 header "Tested with", ADR 0002 D9, D14, §2 Tailscale).
 * Every external effect is injected (command runner, fetch, Tailscale lookup, uid, platform), so tests
 * never run the real claude, tmux, launchctl or tailscale. Nothing here writes a file or starts anything.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { routePath } from "@ccx/protocol";
import { type EnvSource, loopbackOrigin, parsePort, resolvePaths } from "../config";
import { tailscaleFromCli, tailscaleFromInterfaces } from "../config/bind";
import { type CcxInstallOptions, claudeConfigDir, defaultHookBins, installStatus } from "./installer";

/** The Claude Code docs/architecture/claude-code.md was last checked with, and the tmux ADR 0001 was. */
export const TESTED_CLAUDE_VERSION = "2.1.357";
export const TESTED_TMUX_VERSION = "3.6a";
/** Oldest tmux with everything ccx uses (wait-for latch, set-hook -g pane-died, grouped sessions, -L). */
export const MIN_TMUX_VERSION = "3.2";
/** launchd label of the daemon agent (scripts/install-launchd.ts). */
export const LAUNCHD_LABEL = "dev.ccx.daemon";

export type CheckLevel = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
  /** What to run to fix it. */
  fix?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs argv (never through a shell) with a timeout. Rejects if the binary cannot be started. */
export type ExecLike = (argv: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>;
export type DoctorFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DoctorDeps {
  env: EnvSource;
  exec: ExecLike;
  fetch: DoctorFetch;
  uid: number;
  platform: NodeJS.Platform;
  /** First Tailscale IPv4, or undefined. Default: interfaces, then `tailscale ip -4`. */
  tailscale?: () => Promise<string | undefined>;
  /** Install options to compare with (default: what `ccx install` would write for this env). */
  install?: CcxInstallOptions;
  /** Per-check timeout for commands and the health request. */
  timeoutMs?: number;
}

export const defaultExec: ExecLike = async (argv, opts = {}) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: opts.timeoutMs ?? 5000 });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

/** Compare dotted versions numerically ("3.6a" → 3.6, suffix letters compare after numbers). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.split(".").map((p) => /^(\d+)([a-z]*)$/i.exec(p) ?? ["", "0", p]);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const [, na = "0", sa = ""] = pa[i] ?? [];
    const [, nb = "0", sb = ""] = pb[i] ?? [];
    if (Number(na) !== Number(nb)) return Number(na) < Number(nb) ? -1 : 1;
    if (sa !== sb) return sa < sb ? -1 : 1;
  }
  return 0;
}

/** Default install options for an environment (same as `ccx install` without flags). */
export function defaultInstallOptions(env: EnvSource): CcxInstallOptions {
  const { home: ccxHome } = resolvePaths(env);
  const home = env.HOME || "/";
  const dir = claudeConfigDir(home, env);
  return {
    home,
    ccxHome,
    settingsPath: join(dir, "settings.json"),
    claudeMdPath: join(dir, "CLAUDE.md"),
    ...defaultHookBins(ccxHome),
  };
}

async function claudeCheck(deps: DoctorDeps, timeoutMs: number): Promise<DoctorCheck> {
  const bin = deps.env.CCX_CLAUDE_BIN || "claude";
  let res: ExecResult;
  try {
    res = await deps.exec([bin, "--version"], { timeoutMs });
  } catch {
    return { name: "claude", level: "fail", detail: `\`${bin}\` not found`, fix: "install Claude Code" };
  }
  const version = /(\d+\.\d+\.\d+)/.exec(res.stdout)?.[1];
  if (res.code !== 0 || !version) {
    return { name: "claude", level: "fail", detail: `\`${bin} --version\` failed (exit ${res.code})` };
  }
  const cmp = compareVersions(version, TESTED_CLAUDE_VERSION);
  if (cmp === 0) return { name: "claude", level: "ok", detail: `${version} (tested)` };
  return {
    name: "claude",
    level: "warn",
    detail: `${version}; ccx was verified with ${TESTED_CLAUDE_VERSION} (${cmp < 0 ? "older" : "newer"}: hook payloads may differ)`,
  };
}

async function tmuxCheck(deps: DoctorDeps, timeoutMs: number): Promise<DoctorCheck> {
  let res: ExecResult;
  try {
    // `-V` only prints the version: it never contacts a tmux server.
    res = await deps.exec(["tmux", "-V"], { timeoutMs });
  } catch {
    return { name: "tmux", level: "fail", detail: "`tmux` not found", fix: "brew install tmux" };
  }
  const version = /tmux (?:next-)?(\d+\.\d+[a-z]?)/.exec(res.stdout)?.[1];
  if (res.code !== 0 || !version) return { name: "tmux", level: "fail", detail: "`tmux -V` failed" };
  if (compareVersions(version, MIN_TMUX_VERSION) < 0) {
    return {
      name: "tmux",
      level: "fail",
      detail: `${version}; ccx needs ≥ ${MIN_TMUX_VERSION}`,
      fix: "brew upgrade tmux",
    };
  }
  if (version === TESTED_TMUX_VERSION) return { name: "tmux", level: "ok", detail: `${version} (tested)` };
  return { name: "tmux", level: "ok", detail: `${version} (verified with ${TESTED_TMUX_VERSION})` };
}

function installChecks(opts: CcxInstallOptions): DoctorCheck[] {
  let st: ReturnType<typeof installStatus>;
  try {
    st = installStatus(opts);
  } catch (err) {
    return [{ name: "hooks", level: "fail", detail: (err as Error).message }];
  }
  const missing = st.events.filter((e) => !e.installed).map((e) => e.event);
  const outdated = st.events.filter((e) => e.installed && !e.current).map((e) => e.event);
  const fix = "ccx install --apply";
  const checks: DoctorCheck[] = [];
  if (missing.length) {
    checks.push({ name: "hooks", level: "fail", detail: `missing in ${st.settingsPath}: ${missing.join(", ")}`, fix });
  } else if (outdated.length) {
    checks.push({
      name: "hooks",
      level: "warn",
      detail: `outdated in ${st.settingsPath}: ${outdated.join(", ")}`,
      fix,
    });
  } else {
    checks.push({ name: "hooks", level: "ok", detail: `${st.events.length} hooks in ${st.settingsPath}` });
  }
  checks.push(
    st.statusline === "wrapped"
      ? { name: "statusline", level: "ok", detail: "wrapped by ccx-statusline" }
      : { name: "statusline", level: "warn", detail: `statusLine ${st.statusline}`, fix },
  );
  checks.push(
    st.mcpConfig === "current"
      ? { name: "mcp config", level: "ok", detail: "$CCX_HOME/mcp.json is current" }
      : { name: "mcp config", level: "warn", detail: `$CCX_HOME/mcp.json is ${st.mcpConfig}`, fix },
  );
  if (st.claudeMd !== null) {
    checks.push(
      st.claudeMd === "present"
        ? { name: "CLAUDE.md", level: "ok", detail: "rename_thread line present" }
        : { name: "CLAUDE.md", level: "warn", detail: "rename_thread line missing", fix },
    );
  }
  return checks;
}

async function daemonCheck(deps: DoctorDeps, timeoutMs: number): Promise<DoctorCheck> {
  const { tokenPath } = resolvePaths(deps.env);
  let base: string | undefined;
  try {
    base = loopbackOrigin(deps.env.CCX_DAEMON_URL || `http://127.0.0.1:${parsePort(deps.env.CCX_PORT)}`);
  } catch (err) {
    return { name: "daemon", level: "fail", detail: (err as Error).message };
  }
  if (base === undefined) {
    return {
      name: "daemon",
      level: "fail",
      detail: "CCX_DAEMON_URL must be a loopback http URL (http://127.0.0.1:<port>); the token was not sent",
    };
  }
  let token: string;
  try {
    token = readFileSync(tokenPath, "utf8").trim();
  } catch {
    return {
      name: "daemon",
      level: "fail",
      detail: `no token at ${tokenPath}`,
      fix: "start the daemon once: ccx daemon",
    };
  }
  try {
    const res = await deps.fetch(`${base}${routePath("health")}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) {
      return { name: "daemon", level: "fail", detail: `${base} rejected the token in ${tokenPath}` };
    }
    if (!res.ok) return { name: "daemon", level: "fail", detail: `${base} answered HTTP ${res.status}` };
    const body = (await res.json()) as { version?: string; pid?: number };
    return { name: "daemon", level: "ok", detail: `${base} (version ${body.version ?? "?"}, pid ${body.pid ?? "?"})` };
  } catch (err) {
    return {
      name: "daemon",
      level: "fail",
      detail: `not reachable at ${base} (${(err as Error).message})`,
      fix: "ccx daemon (or load the launchd agent)",
    };
  }
}

function permsCheck(deps: DoctorDeps): DoctorCheck {
  const { home, tokenPath } = resolvePaths(deps.env);
  const problems: string[] = [];
  const check = (path: string, want: number) => {
    const st = statSync(path);
    const mode = st.mode & 0o777;
    if (st.uid !== deps.uid) problems.push(`${path} is owned by uid ${st.uid}`);
    if (mode !== want) problems.push(`${path} has mode ${mode.toString(8)} (want ${want.toString(8)})`);
  };
  if (!existsSync(home)) {
    return {
      name: "token",
      level: "warn",
      detail: `${home} does not exist yet`,
      fix: "start the daemon once: ccx daemon",
    };
  }
  check(home, 0o700);
  if (!existsSync(tokenPath)) {
    return {
      name: "token",
      level: "warn",
      detail: `no token at ${tokenPath} yet`,
      fix: "start the daemon once: ccx daemon",
    };
  }
  check(tokenPath, 0o600);
  if (problems.length) {
    return {
      name: "token",
      level: "fail",
      detail: problems.join("; "),
      fix: `chmod 700 ${home} && chmod 600 ${tokenPath}`,
    };
  }
  return { name: "token", level: "ok", detail: `${tokenPath} 600, ${home} 700` };
}

async function tailscaleCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  if (deps.env.CCX_TAILSCALE === "off")
    return { name: "tailscale", level: "info", detail: "disabled (CCX_TAILSCALE=off)" };
  const lookup = deps.tailscale ?? (async () => tailscaleFromInterfaces()[0] ?? (await tailscaleFromCli()));
  const ip = await lookup().catch(() => undefined);
  if (!ip) {
    return {
      name: "tailscale",
      level: "warn",
      detail: "no Tailscale IPv4: remote access is down (loopback only)",
      fix: "tailscale up",
    };
  }
  return { name: "tailscale", level: "ok", detail: ip };
}

async function launchdCheck(deps: DoctorDeps, timeoutMs: number): Promise<DoctorCheck> {
  if (deps.platform !== "darwin") return { name: "launchd", level: "info", detail: "not macOS; skipped" };
  const plist = join(deps.env.HOME || "/", "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  if (!existsSync(plist)) {
    return {
      name: "launchd",
      level: "warn",
      detail: `${plist} not installed (the daemon will not restart on its own)`,
      fix: "bun scripts/install-launchd.ts --apply",
    };
  }
  const target = `gui/${deps.uid}/${LAUNCHD_LABEL}`;
  let res: ExecResult | undefined;
  try {
    // `print` only reads launchd state.
    res = await deps.exec(["launchctl", "print", target], { timeoutMs });
  } catch {
    res = undefined;
  }
  if (res?.code === 0) {
    const pid = /\bpid = (\d+)/.exec(res.stdout)?.[1];
    return { name: "launchd", level: "ok", detail: `${LAUNCHD_LABEL} loaded${pid ? ` (pid ${pid})` : ""}` };
  }
  return {
    name: "launchd",
    level: "warn",
    detail: `${plist} present but ${LAUNCHD_LABEL} is not loaded`,
    fix: `launchctl bootstrap gui/${deps.uid} ${plist}`,
  };
}

/** All checks, in a fixed order. */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const timeoutMs = deps.timeoutMs ?? 3000;
  const [claude, tmux, daemon, tailscale, launchd] = await Promise.all([
    claudeCheck(deps, timeoutMs),
    tmuxCheck(deps, timeoutMs),
    daemonCheck(deps, timeoutMs),
    tailscaleCheck(deps),
    launchdCheck(deps, timeoutMs),
  ]);
  return [
    claude,
    tmux,
    ...installChecks(deps.install ?? defaultInstallOptions(deps.env)),
    daemon,
    permsCheck(deps),
    tailscale,
    launchd,
  ];
}
