/** Prerequisites (QA P1 #9): tools on the daemon's PATH, versions, signed in; never the real claude. Temp HOME. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import type { ExecLike } from "./doctor";
import { checkPrerequisites, claudeSignIn, PrerequisiteCache, readiness } from "./prereqs";

function bin(names: string[]): string {
  const dir = join(tempDir("prereq-bin-"), "bin");
  mkdirSync(dir);
  for (const n of names) writeFileSync(join(dir, n), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}

const versions =
  (out: Record<string, string>): ExecLike =>
  async (argv) => {
    const name = (argv[0] ?? "").split("/").pop() as string;
    if (!(name in out)) throw new Error(`unexpected ${argv.join(" ")}`);
    return { code: 0, stdout: out[name] as string, stderr: "" };
  };

const good = { tmux: "tmux 3.6a\n", claude: "2.1.346 (Claude Code)\n", git: "git version 2.50.1\n" };

describe("checkPrerequisites", () => {
  test("everything present and signed in: ready", async () => {
    const home = tempDir("prereq-home-");
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "u", emailAddress: "e" } }),
    );
    const p = await checkPrerequisites({
      path: bin(["tmux", "claude", "git"]),
      claudeBin: "claude",
      home,
      env: {},
      exec: versions(good),
      now: () => 7,
    });
    expect(p.tmux).toMatchObject({ ok: true, version: "3.6a", minVersion: "3.2" });
    expect(p.claude).toMatchObject({ ok: true, version: "2.1.346", signedIn: true, signInMethod: "claude.ai" });
    expect(p.git).toMatchObject({ ok: true, version: "2.50.1" });
    expect(p.claude.path).toEndWith("/claude");
    expect(p.checkedAt).toBe(7);
    expect(readiness(p)).toEqual({ service: true, claude: true });
  });

  test("Apple's git stub without the developer tools is never run (it would ask to install them)", async () => {
    if (process.platform !== "darwin" || !existsSync("/usr/bin/git")) return;
    const ran: string[] = [];
    const exec: ExecLike = async (argv, opts) => {
      ran.push(argv.join(" "));
      if (argv[0] === "/usr/bin/xcode-select")
        return { code: 2, stdout: "", stderr: "unable to get active developer directory" };
      return versions(good)(argv, opts);
    };
    const p = await checkPrerequisites({
      path: `${bin(["tmux", "claude"])}:/usr/bin`,
      claudeBin: "claude",
      home: tempDir("prereq-home-stub-"),
      env: {},
      exec,
      now: () => 1,
    });
    expect(ran).toContain("/usr/bin/xcode-select -p");
    expect(ran).not.toContain("/usr/bin/git --version");
    expect(p.git).toMatchObject({ ok: false, fix: "xcode-select --install" });
    expect(p.git.problem).toContain("developer tools");
  });

  test("missing, too old, not signed in: each named with a fix; not ready", async () => {
    const home = tempDir("prereq-home2-");
    const p = await checkPrerequisites({
      path: bin(["tmux", "git"]),
      claudeBin: "claude",
      home,
      env: {},
      exec: versions({ ...good, tmux: "tmux 2.9\n" }),
      now: () => 1,
    });
    expect(p.tmux).toMatchObject({ ok: false, version: "2.9", fix: "brew upgrade tmux" });
    expect(p.tmux.problem).toContain("too old");
    expect(p.claude).toMatchObject({ ok: false, signedIn: false });
    expect(p.claude.problem).toContain("not installed");
    expect(readiness(p).claude).toBe(false);
    const signedOut = await checkPrerequisites({
      path: bin(["tmux", "claude", "git"]),
      claudeBin: "claude",
      home,
      env: {},
      exec: versions(good),
      now: () => 1,
    });
    expect(signedOut.claude).toMatchObject({ ok: true, signedIn: false });
    expect(signedOut.claude.fix).toContain("sign in");
    expect(readiness(signedOut).claude).toBe(false);
    expect(readiness(undefined)).toEqual({ service: true, claude: false });
  });

  test("sign-in evidence: API key / Bedrock / Vertex in the environment, an API key in ~/.claude.json", async () => {
    const home = tempDir("prereq-home3-");
    const none = { managedSettings: join(home, "no-managed.json") };
    const sign = (env: Record<string, string>) => claudeSignIn(home, env, none);
    expect(await sign({ ANTHROPIC_API_KEY: "x" })).toEqual({ signedIn: true, signInMethod: "api_key" });
    expect(await sign({ CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual({ signedIn: true, signInMethod: "bedrock" });
    expect(await sign({ CLAUDE_CODE_USE_VERTEX: "1" })).toEqual({ signedIn: true, signInMethod: "vertex" });
    expect(await sign({})).toEqual({ signedIn: false });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ primaryApiKey: "k" }));
    expect(await sign({})).toEqual({ signedIn: true, signInMethod: "api_key" });
    // Unreadable is unknown, never "signed out".
    writeFileSync(join(home, ".claude.json"), "{ broken");
    expect(await sign({})).toEqual({ signedIn: "unknown" });
    const cfg = tempDir("prereq-cfg-");
    writeFileSync(join(cfg, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "e" } }));
    expect(await claudeSignIn(home, { CLAUDE_CONFIG_DIR: cfg }, none)).toEqual({
      signedIn: true,
      signInMethod: "claude.ai",
    });
  });

  test("QA P1: an API key in Claude settings (env block, apiKeyHelper, project settings) counts as signed in", async () => {
    // The documented setup: no account in ~/.claude.json, the key in the settings' env block.
    const cfg = tempDir("prereq-settings-");
    writeFileSync(join(cfg, ".claude.json"), JSON.stringify({ numStartups: 3 }));
    const none = { managedSettings: join(cfg, "no-managed.json") };
    const env = { CLAUDE_CONFIG_DIR: cfg };
    expect(await claudeSignIn("/nonexistent", env, none)).toEqual({ signedIn: false });
    writeFileSync(
      join(cfg, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-test-value", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }),
    );
    expect(await claudeSignIn("/nonexistent", env, none)).toEqual({ signedIn: true, signInMethod: "api_key" });
    writeFileSync(join(cfg, "settings.json"), JSON.stringify({ apiKeyHelper: "~/bin/key-helper" }));
    expect(await claudeSignIn("/nonexistent", env, none)).toEqual({ signedIn: true, signInMethod: "api_key" });
    writeFileSync(join(cfg, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "true" } }));
    expect(await claudeSignIn("/nonexistent", env, none)).toEqual({ signedIn: true, signInMethod: "bedrock" });
    // A project's own settings.
    writeFileSync(join(cfg, "settings.json"), "{}");
    const project = tempDir("prereq-project-");
    mkdirSync(join(project, ".claude"));
    writeFileSync(
      join(project, ".claude", "settings.local.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "t" } }),
    );
    expect(await claudeSignIn("/nonexistent", env, { ...none, projects: [project] })).toEqual({
      signedIn: true,
      signInMethod: "api_key",
    });
    // A settings file that cannot be parsed: unknown, not signed out.
    writeFileSync(join(cfg, "settings.json"), "{ nope");
    expect(await claudeSignIn("/nonexistent", env, none)).toEqual({ signedIn: "unknown" });
    // Readiness: unknown does not block, false does.
    const base = {
      tmux: { name: "tmux" as const, ok: true },
      git: { name: "git" as const, ok: true },
      checkedAt: 1,
    };
    expect(readiness({ ...base, claude: { name: "claude", ok: true, signedIn: "unknown" } }).claude).toBe(true);
    expect(readiness({ ...base, claude: { name: "claude", ok: true, signedIn: false } }).claude).toBe(false);
  });

  test("QA P1: a completed turn verifies sign-in for the daemon's lifetime", async () => {
    const cache = new PrerequisiteCache(async () => ({
      tmux: { name: "tmux", ok: true },
      claude: { name: "claude", ok: true, signedIn: false, problem: "Claude Code is not signed in.", fix: "sign in" },
      git: { name: "git", ok: true },
      checkedAt: 1,
    }));
    expect((await cache.refresh()).claude.signedIn).toBe(false);
    cache.verifySignIn();
    expect(cache.get()?.claude).toEqual({ name: "claude", ok: true, signedIn: true, signInVerified: true });
    expect((await cache.refresh()).claude).toMatchObject({ signedIn: true, signInVerified: true });
    expect(readiness(cache.get()).claude).toBe(true);
  });

  test("a tool that fails or hangs is reported, never thrown", async () => {
    const p = await checkPrerequisites({
      path: bin(["tmux", "claude", "git"]),
      claudeBin: "claude",
      home: tempDir("prereq-home4-"),
      env: {},
      exec: async (argv) => {
        if ((argv[0] ?? "").endsWith("claude")) throw new Error("timed out");
        return { code: 1, stdout: "", stderr: "boom" };
      },
      now: () => 1,
    });
    expect(p.claude.ok).toBe(false);
    expect(p.claude.problem).toContain("could not run");
    expect(p.tmux.problem).toContain("failed");
  });
});

test("the cache answers the last check and rechecks on demand", async () => {
  let n = 0;
  const cache = new PrerequisiteCache(async () => {
    n++;
    return {
      tmux: { name: "tmux", ok: true },
      claude: { name: "claude", ok: n > 1 },
      git: { name: "git", ok: true },
      checkedAt: n,
    };
  });
  expect(cache.get()).toBeUndefined();
  await cache.refresh();
  expect(cache.get()?.claude.ok).toBe(false);
  expect((await cache.refresh()).claude.ok).toBe(true);
  expect(n).toBe(2);
});
