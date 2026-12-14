/**
 * Prerequisites (QA P1 #9): "Service running" is not "Ready to start Claude". tmux, claude and git are looked up the
 * way the daemon will run them (its PATH), with their versions, and whether claude is signed in when that can be
 * told without running it: Claude Code keeps the account (claude.ai login) or API key in `~/.claude.json`
 * (`$CLAUDE_CONFIG_DIR/.claude.json`), and the environment can select an API key, Bedrock or Vertex. The
 * credentials themselves live in the Keychain and are never read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Prerequisite, Prerequisites, Readiness } from "@ccx/protocol";
import { compareVersions, type ExecLike, MIN_TMUX_VERSION } from "./doctor";

export interface PrereqOptions {
  /** PATH the daemon runs tools with. */
  path: string;
  /** claude binary (CCX_CLAUDE_BIN or `claude`). */
  claudeBin: string;
  /** The user's home (`~/.claude.json`). */
  home: string;
  /** CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, CLAUDE_CODE_USE_BEDROCK, … */
  env: Readonly<Record<string, string | undefined>>;
  exec: ExecLike;
  now: () => number;
  /** Per tool. Default 5000 ms. */
  timeoutMs?: number;
}

function which(bin: string, path: string): string | undefined {
  if (bin.includes("/")) return Bun.which(bin) ?? undefined;
  return Bun.which(bin, { PATH: path }) ?? undefined;
}

async function version(
  o: PrereqOptions,
  argv: string[],
  pattern: RegExp,
): Promise<{ version?: string; failed?: string }> {
  try {
    const r = await o.exec(argv, { timeoutMs: o.timeoutMs ?? 5000 });
    const v = pattern.exec(`${r.stdout}\n${r.stderr}`)?.[1];
    if (r.code !== 0) return { failed: `\`${argv.join(" ")}\` failed (exit ${r.code})` };
    return v ? { version: v } : { failed: `\`${argv.join(" ")}\` printed no version` };
  } catch (err) {
    return { failed: `\`${argv.join(" ")}\` could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** How claude authenticates, from the environment and `~/.claude.json` (never the Keychain). */
export function claudeSignIn(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Pick<Prerequisite, "signedIn" | "signInMethod"> {
  if (env.CLAUDE_CODE_USE_BEDROCK === "1") return { signedIn: true, signInMethod: "bedrock" };
  if (env.CLAUDE_CODE_USE_VERTEX === "1") return { signedIn: true, signInMethod: "vertex" };
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return { signedIn: true, signInMethod: "api_key" };
  const file = join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    // Never ran, or never signed in on this Mac.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { signedIn: false } : {};
  }
  try {
    const cfg = JSON.parse(text) as {
      oauthAccount?: { accountUuid?: unknown; emailAddress?: unknown };
      primaryApiKey?: unknown;
    };
    if (cfg.oauthAccount && (cfg.oauthAccount.accountUuid || cfg.oauthAccount.emailAddress)) {
      return { signedIn: true, signInMethod: "claude.ai" };
    }
    if (typeof cfg.primaryApiKey === "string" && cfg.primaryApiKey) return { signedIn: true, signInMethod: "api_key" };
    return { signedIn: false };
  } catch {
    return {};
  }
}

export async function checkPrerequisites(o: PrereqOptions): Promise<Prerequisites> {
  const tmuxPath = which("tmux", o.path);
  const claudePath = which(o.claudeBin, o.path);
  const gitPath = which("git", o.path);
  const [tmuxV, claudeV, gitV] = await Promise.all([
    tmuxPath ? version(o, [tmuxPath, "-V"], /tmux (?:next-)?(\d+\.\d+[a-z]?)/) : undefined,
    claudePath ? version(o, [claudePath, "--version"], /(\d+\.\d+\.\d+)/) : undefined,
    gitPath ? version(o, [gitPath, "--version"], /git version (\d+(?:\.\d+)+)/) : undefined,
  ]);

  const tmux: Prerequisite = { name: "tmux", ok: false, minVersion: MIN_TMUX_VERSION };
  if (!tmuxPath) {
    tmux.problem = "tmux is not installed. ccx runs every terminal and Claude session inside it.";
    tmux.fix = "brew install tmux";
  } else {
    tmux.path = tmuxPath;
    if (tmuxV?.version) tmux.version = tmuxV.version;
    if (!tmuxV?.version) tmux.problem = tmuxV?.failed ?? "tmux did not report its version";
    else if (compareVersions(tmuxV.version, MIN_TMUX_VERSION) < 0) {
      tmux.problem = `tmux ${tmuxV.version} is too old; ccx needs ${MIN_TMUX_VERSION} or newer.`;
      tmux.fix = "brew upgrade tmux";
    } else tmux.ok = true;
  }

  const claude: Prerequisite = { name: "claude", ok: false, ...claudeSignIn(o.home, o.env) };
  if (!claudePath) {
    claude.problem = "Claude Code is not installed (the `claude` command was not found).";
    claude.fix = "curl -fsSL https://claude.ai/install.sh | bash";
  } else {
    claude.path = claudePath;
    if (claudeV?.version) {
      claude.version = claudeV.version;
      claude.ok = true;
    } else claude.problem = claudeV?.failed ?? "claude did not report its version";
    if (claude.ok && claude.signedIn === false) {
      claude.problem = "Claude Code is not signed in.";
      claude.fix = "Run `claude` once in a terminal and sign in.";
    }
  }

  const git: Prerequisite = { name: "git", ok: false };
  if (!gitPath) {
    git.problem = "git is not installed; projects are git repositories.";
    git.fix = "xcode-select --install";
  } else {
    git.path = gitPath;
    if (gitV?.version) {
      git.version = gitV.version;
      git.ok = true;
    } else git.problem = gitV?.failed ?? "git did not report its version";
  }
  return { tmux, claude, git, checkedAt: o.now() };
}

/** Ready to start Claude: tmux and claude usable, and claude not known to be signed out. */
export function readiness(p: Prerequisites | undefined): Readiness {
  const claude = p ? p.tmux.ok && p.claude.ok && p.claude.signedIn !== false : false;
  return { service: true, claude };
}

/** Cached check for GET /v1/health (refreshed in the background), POST /v1/prerequisites rechecks now. */
export class PrerequisiteCache {
  private value: Prerequisites | undefined;
  private running: Promise<Prerequisites> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly check: () => Promise<Prerequisites>,
    private readonly log?: (message: string, err?: unknown) => void,
  ) {}

  get(): Prerequisites | undefined {
    return this.value;
  }

  refresh(): Promise<Prerequisites> {
    this.running ??= this.check()
      .then((v) => {
        this.value = v;
        return v;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  start(everyMs = 60_000): void {
    void this.refresh().catch((err) => this.log?.("prerequisite check failed", err));
    if (everyMs > 0 && !this.timer) {
      this.timer = setInterval(
        () => void this.refresh().catch((err) => this.log?.("prerequisite check failed", err)),
        everyMs,
      );
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
