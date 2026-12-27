/**
 * Prerequisites (QA P1 #9): "Service running" is not "Ready to start Claude". tmux, claude and git are looked up the
 * way the daemon will run them (its PATH), with their versions, and whether claude is signed in when that can be
 * told without running it: Claude Code keeps the account (claude.ai login) or API key in `~/.claude.json`
 * (`$CLAUDE_CONFIG_DIR/.claude.json`), and the environment can select an API key, Bedrock or Vertex. The
 * credentials themselves live in the Keychain and are never read.
 *
 * Settings-based auth (QA 2026-12-15 P1): an API key or a backend can also come from Claude Code's settings files: an
 * `env` block (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK / _VERTEX) or `apiKeyHelper`, in the
 * user settings (`$CLAUDE_CONFIG_DIR/settings.json`, default `~/.claude/settings.json`), managed settings, or a
 * project's `.claude/settings.json` / `.claude/settings.local.json`. Those files are only read (never written), and
 * only whether a key is present is looked at: no value is kept or logged. Anything that cannot be read or parsed
 * makes the answer `"unknown"`, never `false`; a completed Claude turn proves it (`signInVerified`, kept for the
 * daemon's lifetime).
 */
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Prerequisite, Prerequisites, Readiness } from "@ccx/protocol";
import { folderGate } from "../access";
import { compareVersions, type ExecLike, MIN_CODEX_VERSION, MIN_TMUX_VERSION, whichIn } from "./doctor";

export interface PrereqOptions {
  /** PATH the daemon runs tools with. */
  path: string;
  /** claude binary (CCX_CLAUDE_BIN or `claude`). */
  claudeBin: string;
  /** The user's home (`~/.claude.json`). */
  home: string;
  /** CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, CLAUDE_CODE_USE_BEDROCK, … */
  env: Readonly<Record<string, string | undefined>>;
  /** Registered project folders: their `.claude/settings*.json` may configure the API key. */
  projects?: () => readonly string[];
  /** Managed settings file (default /Library/Application Support/ClaudeCode/managed-settings.json). */
  managedSettings?: string;
  exec: ExecLike;
  now: () => number;
  /** Per tool. Default 5000 ms. */
  timeoutMs?: number;
}

async function version(
  o: Pick<PrereqOptions, "exec" | "timeoutMs">,
  argv: string[],
  pattern: RegExp,
  env?: PrereqOptions["env"],
): Promise<{ version?: string; failed?: string }> {
  try {
    const r = await o.exec(argv, { timeoutMs: o.timeoutMs ?? 5000, ...(env ? { env } : {}) });
    const v = pattern.exec(`${r.stdout}\n${r.stderr}`)?.[1];
    if (r.code !== 0) return { failed: `\`${argv.join(" ")}\` failed (exit ${r.code})` };
    return v ? { version: v } : { failed: `\`${argv.join(" ")}\` printed no version` };
  } catch (err) {
    return { failed: `\`${argv.join(" ")}\` could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Without Apple's developer tools, /usr/bin/git is a stub that asks to install them each time it runs (and the check
 * repeats every minute). `xcode-select -p` never asks.
 */
async function isGitStub(o: PrereqOptions, gitPath: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  let real = gitPath;
  try {
    real = realpathSync(gitPath);
  } catch {}
  if (real !== "/usr/bin/git") return false;
  try {
    return (await o.exec(["/usr/bin/xcode-select", "-p"], { timeoutMs: o.timeoutMs ?? 5000 })).code !== 0;
  } catch {
    return true;
  }
}

type SignIn = Pick<Prerequisite, "signedIn" | "signInMethod">;

const truthy = (v: unknown) => typeof v === "string" && /^(1|true|yes|on)$/i.test(v.trim());
const present = (v: unknown) => typeof v === "string" && v.trim() !== "";

/** Auth selected by environment variables (the daemon's, or a settings file's `env` block). Presence only. */
function fromEnv(env: Readonly<Record<string, unknown>>): SignIn | undefined {
  if (truthy(env.CLAUDE_CODE_USE_BEDROCK)) return { signedIn: true, signInMethod: "bedrock" };
  if (truthy(env.CLAUDE_CODE_USE_VERTEX)) return { signedIn: true, signInMethod: "vertex" };
  if (present(env.ANTHROPIC_API_KEY) || present(env.ANTHROPIC_AUTH_TOKEN)) {
    return { signedIn: true, signInMethod: "api_key" };
  }
  return undefined;
}

type Read = { ok: true; json: unknown } | { ok: false; missing: boolean };

/** Read and parse a JSON file (gated: never a privacy folder that is not known to be accessible). */
async function readJson(path: string): Promise<Read> {
  if (!folderGate().mayTouch(path)) return { ok: false, missing: false };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    return { ok: false, missing: (err as NodeJS.ErrnoException).code === "ENOENT" };
  }
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch {
    return { ok: false, missing: false };
  }
}

/** A Claude Code settings file: its `env` block or `apiKeyHelper` configures auth. Keys only, never values. */
function fromSettings(json: unknown): SignIn | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const s = json as { env?: unknown; apiKeyHelper?: unknown };
  const env = typeof s.env === "object" && s.env !== null ? fromEnv(s.env as Record<string, unknown>) : undefined;
  if (env) return env;
  if (present(s.apiKeyHelper)) return { signedIn: true, signInMethod: "api_key" };
  return undefined;
}

export interface SignInSources {
  /** Registered project folders (their `.claude/settings.json` and `.claude/settings.local.json`). */
  projects?: readonly string[];
  /** Managed settings file; default the macOS location. */
  managedSettings?: string;
}

export const MANAGED_SETTINGS = "/Library/Application Support/ClaudeCode/managed-settings.json";

/**
 * How claude authenticates, from the environment, Claude Code's settings files and `~/.claude.json` (never the
 * Keychain, never a value). `signedIn: false` only when `~/.claude.json` says so (missing, or no account / key) and
 * nothing else configures auth; anything unreadable makes it `"unknown"`.
 */
export async function claudeSignIn(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  sources: SignInSources = {},
): Promise<SignIn> {
  const direct = fromEnv(env);
  if (direct) return direct;
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  let unreadable = false;
  const settingsFiles = [
    sources.managedSettings ?? MANAGED_SETTINGS,
    join(configDir, "settings.json"),
    ...(sources.projects ?? []).flatMap((p) => [
      join(p, ".claude", "settings.json"),
      join(p, ".claude", "settings.local.json"),
    ]),
  ];
  for (const file of settingsFiles) {
    const r = await readJson(file);
    if (!r.ok) {
      if (!r.missing) unreadable = true;
      continue;
    }
    const found = fromSettings(r.json);
    if (found) return found;
  }
  const account = await readJson(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"));
  if (!account.ok) {
    // Never ran, or never signed in on this Mac (unless a file that could not be read says otherwise).
    return account.missing && !unreadable ? { signedIn: false } : { signedIn: "unknown" };
  }
  const cfg = (account.json ?? {}) as {
    oauthAccount?: { accountUuid?: unknown; emailAddress?: unknown };
    primaryApiKey?: unknown;
  };
  if (cfg.oauthAccount && (cfg.oauthAccount.accountUuid || cfg.oauthAccount.emailAddress)) {
    return { signedIn: true, signInMethod: "claude.ai" };
  }
  if (present(cfg.primaryApiKey)) return { signedIn: true, signInMethod: "api_key" };
  return unreadable ? { signedIn: "unknown" } : { signedIn: false };
}

export async function checkPrerequisites(o: PrereqOptions): Promise<Prerequisites> {
  const tmuxPath = whichIn("tmux", o.path);
  const claudePath = whichIn(o.claudeBin, o.path);
  const foundGit = whichIn("git", o.path);
  const gitStub = foundGit !== undefined && (await isGitStub(o, foundGit));
  const gitPath = gitStub ? undefined : foundGit;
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

  const signIn = await claudeSignIn(o.home, o.env, {
    ...(o.projects ? { projects: o.projects() } : {}),
    ...(o.managedSettings ? { managedSettings: o.managedSettings } : {}),
  });
  const claude: Prerequisite = { name: "claude", ok: false, ...signIn };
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
    git.problem = gitStub
      ? "Apple's command line developer tools are not installed; worktrees and branches need their git."
      : "git is not installed; worktrees and branches need it.";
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

export interface CodexOptions extends Pick<PrereqOptions, "path" | "exec" | "timeoutMs"> {
  /** Codex's whole environment: CODEX_HOME, or else HOME, says whose account is asked about. */
  env: Readonly<Record<string, string | undefined>>;
  /** codex binary (CCX_CODEX_BIN or `codex`). */
  codexBin: string;
  /** Whether Codex itself wants an account it does not have. Default: asks its app server (codexWantsAccount). */
  wantsAccount?: (codex: string, env: CodexOptions["env"]) => Promise<boolean>;
}

/** Codex on this Mac, for AgentInfo: `reason` says why it cannot start a thread. */
export interface CodexCheck {
  ready: boolean;
  version?: string;
  reason?: string;
}

/**
 * Codex says itself whether it is signed in (`codex login status`: exit 0 when it is), so ccx never opens its
 * auth.json or its Keychain item. That command only knows accounts. Somebody with a model provider of their own in
 * config.toml needs none, and only the app server tells: it is asked when the first answer is no. When nothing can be
 * found out, Codex starts and asks in its terminal.
 */
export async function checkCodex(o: CodexOptions): Promise<CodexCheck> {
  const codex = whichIn(o.codexBin, o.path);
  if (!codex) return { ready: false, reason: "Codex is not installed (the `codex` command was not found)." };
  const v = await version(o, [codex, "--version"], /(\d+\.\d+\.\d+)/, o.env);
  if (!v.version) return { ready: false, reason: v.failed ?? "codex did not report its version" };
  if (compareVersions(v.version, MIN_CODEX_VERSION) < 0) {
    const reason = `Update Codex: ${v.version} is installed, Undercut needs ${MIN_CODEX_VERSION} or newer.`;
    return { ready: false, version: v.version, reason };
  }
  const status = await o
    .exec([codex, "login", "status"], { timeoutMs: o.timeoutMs ?? 5000, env: o.env })
    .catch(() => undefined);
  if (status?.code === 1 && (await (o.wantsAccount ?? codexWantsAccount)(codex, o.env).catch(() => false))) {
    return {
      ready: false,
      version: v.version,
      reason: "Codex is not signed in. Run `codex` once in a terminal and sign in.",
    };
  }
  return { ready: true, version: v.version };
}

/** `account/read` of an app server on stdio, which starts no thread and sends nothing to a model. */
async function codexWantsAccount(codex: string, env: CodexOptions["env"]): Promise<boolean> {
  const ask = [
    { id: 1, method: "initialize", params: { clientInfo: { name: "ccx", title: "Undercut", version: "0" } } },
    { method: "initialized" },
    { id: 2, method: "account/read", params: { refreshToken: false } },
  ];
  // It ends without an answer when stdin is closed: the pipe stays open until the answer is there.
  const proc = Bun.spawn([codex, "app-server"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5000,
  });
  try {
    proc.stdin.write(ask.map((m) => `${JSON.stringify(m)}\n`).join(""));
    proc.stdin.flush();
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      text += decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) {
        const answer = JSON.parse(line) as {
          id?: number;
          result?: { account?: unknown; requiresOpenaiAuth?: unknown };
        };
        if (answer.id === 2) return answer.result?.requiresOpenaiAuth === true && !answer.result.account;
      }
    }
    return false;
  } finally {
    proc.kill("SIGKILL");
  }
}

/** Ready to start Claude: tmux and claude usable, and claude not known to be signed out. */
export function readiness(p: Prerequisites | undefined): Readiness {
  const claude = p ? p.tmux.ok && p.claude.ok && p.claude.signedIn !== false : false;
  return { service: true, claude };
}

/**
 * Cached check for GET /v1/health (refreshed in the background), POST /v1/prerequisites rechecks now. A completed
 * Claude turn (verifySignIn) marks claude signed in for the daemon's lifetime, whatever the files say.
 */
export class PrerequisiteCache {
  private value: Prerequisites | undefined;
  private running: Promise<Prerequisites> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private verified = false;

  constructor(
    private readonly check: () => Promise<Prerequisites>,
    private readonly log?: (message: string, err?: unknown) => void,
  ) {}

  get(): Prerequisites | undefined {
    return this.value;
  }

  /** A Claude turn completed: claude is signed in (until the daemon stops). */
  verifySignIn(): void {
    if (this.verified) return;
    this.verified = true;
    if (this.value) this.value = this.withVerified(this.value);
  }

  private withVerified(p: Prerequisites): Prerequisites {
    if (!this.verified) return p;
    const claude: Prerequisite = { ...p.claude, signedIn: true, signInVerified: true };
    if (p.claude.signedIn === false) {
      delete claude.problem;
      delete claude.fix;
    }
    return { ...p, claude };
  }

  refresh(): Promise<Prerequisites> {
    this.running ??= this.check()
      .then((raw) => {
        const v = this.withVerified(raw);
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
