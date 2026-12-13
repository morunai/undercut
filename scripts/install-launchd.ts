#!/usr/bin/env bun
/**
 * Render the ccx daemon LaunchAgent from apps/daemon/launchd/dev.ccx.daemon.plist.template.
 *
 *   bun scripts/install-launchd.ts            dry-run: plist on stdout, notes on stderr, writes nothing
 *   bun scripts/install-launchd.ts --apply    write ~/Library/LaunchAgents/dev.ccx.daemon.plist (macOS only)
 *
 * It never loads the agent. After --apply it prints the launchctl command for the user to run.
 * Options: --bun <path> (default: `bun` on PATH, else this bun), --ccx-home <dir> (default: $CCX_HOME or ~/.ccx), --help.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const LABEL = "dev.ccx.daemon";
export const REPO_ROOT = resolve(import.meta.dir, "..");
export const TEMPLATE_PATH = join(REPO_ROOT, "apps/daemon/launchd", `${LABEL}.plist.template`);
export const DAEMON_ENTRY = join(REPO_ROOT, "apps/daemon/src/cli/main.ts");
/** launchd starts agents with a minimal PATH; tmux, git and claude usually live in Homebrew. */
export const BASE_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export interface PlistVars {
  LABEL: string;
  BUN: string;
  ENTRY: string;
  WORKDIR: string;
  HOME: string;
  CCX_HOME: string;
  LOG_DIR: string;
  PATH: string;
}

export interface Options {
  apply: boolean;
  help: boolean;
  bun?: string;
  ccxHome?: string;
}

export class UsageError extends Error {}

export function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { apply: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      return v;
    };
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--bun") opts.bun = value();
    else if (arg === "--ccx-home") opts.ccxHome = value();
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return opts;
}

export function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Substitute {{KEY}} placeholders (XML-escaped). Throws on any unknown or leftover placeholder. */
export function renderPlist(template: string, vars: PlistVars): string {
  const table = vars as unknown as Record<string, string>;
  // Only substitute inside the <plist> body: the header comment documents the placeholder names.
  const start = template.indexOf("<plist");
  if (start < 0) throw new Error("template has no <plist> element");
  const body = template.slice(start).replace(/\{\{([A-Z_]+)\}\}/g, (_, key: string) => {
    const v = table[key];
    if (v === undefined) throw new Error(`template placeholder {{${key}}} has no value`);
    return xmlEscape(v);
  });
  if (/\{\{|\}\}/.test(body)) throw new Error("template has a malformed placeholder");
  // Drop the template's maintainer comment from the rendered output.
  const head = template.slice(0, start).replace(/<!--[\s\S]*?-->\s*/g, "");
  return head + body;
}

/** Reads HOME and CCX_HOME. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Absolute path, or throw: launchd does not expand ~ or resolve relative paths. */
function absolute(name: string, p: string): string {
  if (!isAbsolute(p)) throw new UsageError(`${name} must be an absolute path, got "${p}"`);
  return p;
}

/**
 * `claudePath`: where `claude` is found on the installing user's PATH (e.g. ~/.local/bin/claude from the native
 * installer). Its directory goes on the agent's PATH: the daemon (and the tmux server it starts) execs `claude`
 * by name, and launchd's minimal PATH would not find it after a reboot.
 */
export function resolveVars(opts: Options, env: Env, execPath: string, claudePath?: string): PlistVars {
  const home = absolute("HOME", env.HOME || homedir());
  const ccxHome = absolute("--ccx-home / CCX_HOME", opts.ccxHome ?? (env.CCX_HOME || join(home, ".ccx")));
  const bun = absolute("--bun", opts.bun ?? execPath);
  const claudeDir = claudePath && isAbsolute(claudePath) ? [dirname(claudePath)] : [];
  const path = [...new Set([dirname(bun), ...claudeDir, ...BASE_PATH])].join(":");
  return {
    LABEL,
    BUN: bun,
    ENTRY: DAEMON_ENTRY,
    WORKDIR: REPO_ROOT,
    HOME: home,
    CCX_HOME: ccxHome,
    LOG_DIR: join(ccxHome, "logs"),
    PATH: path,
  };
}

export function targetPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  platform: NodeJS.Platform;
  env: Env;
  execPath: string;
  /** `claude` on the installing user's PATH, if any (see resolveVars). */
  claudePath?: string;
  uid: number;
}

const USAGE = `usage: bun scripts/install-launchd.ts [--apply] [--bun <path>] [--ccx-home <dir>]
  default   dry-run: print the rendered plist to stdout and write nothing
  --apply   write ~/Library/LaunchAgents/${LABEL}.plist (macOS only; does not load it)`;

export function run(argv: readonly string[], io: Io): number {
  let opts: Options;
  let vars: PlistVars;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      io.out(USAGE);
      return 0;
    }
    vars = resolveVars(opts, io.env, io.execPath, io.claudePath);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`install-launchd: ${e.message}\n${USAGE}`);
    return 2;
  }

  const plist = renderPlist(readFileSync(TEMPLATE_PATH, "utf8"), vars);
  const target = targetPath(vars.HOME);
  const load = `launchctl bootstrap gui/${io.uid} ${target}`;

  if (!opts.apply) {
    io.out(plist);
    io.err(`# dry-run: nothing written. Re-run with --apply to write ${target}`);
    return 0;
  }
  if (io.platform !== "darwin") {
    io.err("install-launchd: --apply is macOS only (launchd)");
    return 1;
  }
  if (!existsSync(vars.ENTRY)) {
    io.err(`install-launchd: daemon entry not found: ${vars.ENTRY}`);
    return 1;
  }
  mkdirSync(vars.LOG_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, plist, { mode: 0o644 });
  chmodSync(target, 0o644);
  io.err(
    `wrote ${target}\nNot loaded. To start it:\n  ${load}\nTo stop it:\n  launchctl bootout gui/${io.uid}/${LABEL}`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = run(process.argv.slice(2), {
    out: (s) => process.stdout.write(`${s}${s.endsWith("\n") ? "" : "\n"}`),
    err: (s) => process.stderr.write(`${s}\n`),
    platform: process.platform,
    env: process.env,
    // Prefer the PATH shim (e.g. /opt/homebrew/bin/bun): stable across bun upgrades, unlike the versioned binary.
    execPath: Bun.which("bun") ?? process.execPath,
    claudePath: Bun.which("claude") ?? undefined,
    uid: process.getuid?.() ?? 0,
  });
}
