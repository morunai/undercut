import { describe, expect, test } from "bun:test";
import { buildLaunch } from "../threads/launch";
import { isScrubbedClaudeVar, SESSION_MARKERS, scrubbedNames, tmuxClientEnv, utf8LocaleEnv } from "./env";

/** What a daemon started from a Claude Code shell on a Bedrock / Vertex / API-key setup inherits. */
const inherited = {
  // parent-session markers (harmful: subprocess lineage, parent IPC)
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  CLAUDE_CODE_SESSION_ID: "11111111-1111-4111-8111-111111111111",
  CLAUDE_CODE_CHILD_SESSION: "1",
  CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/parent.sock",
  CLAUDE_CODE_MESSAGING_TOKEN: "parent-ipc",
  ORCA_AGENT_HOOK_PORT: "1234",
  TMUX: "/tmp/tmux-501/default,1,0",
  TMUX_PANE: "%1",
  // backend / provider configuration (must survive)
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_USE_VERTEX: "1",
  CLAUDE_CODE_USE_FOUNDRY: "1",
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth",
  CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
  ANTHROPIC_BASE_URL: "https://glm.example.test/api/anthropic",
  ANTHROPIC_AUTH_TOKEN: "glm-key",
  ANTHROPIC_API_KEY: "sk-test",
  ANTHROPIC_MODEL: "glm-4.6",
  ANTHROPIC_SMALL_FAST_MODEL: "glm-4.5-air",
  AWS_REGION: "us-east-1",
  AWS_PROFILE: "work",
  CLOUD_ML_REGION: "us-east5",
  ANTHROPIC_VERTEX_PROJECT_ID: "my-project",
  PATH: "/usr/bin:/bin",
};

const KEEP = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "AWS_REGION",
  "AWS_PROFILE",
  "CLOUD_ML_REGION",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "PATH",
];

describe("env scrub (D27, D34; backend vars kept)", () => {
  test("only the parent-session markers and ORCA_* are scrubbed", () => {
    for (const name of SESSION_MARKERS) expect(isScrubbedClaudeVar(name)).toBe(true);
    expect(isScrubbedClaudeVar("ORCA_PANE_KEY")).toBe(true);
    for (const name of KEEP) expect(isScrubbedClaudeVar(name)).toBe(false);
    // An unknown future CLAUDE_CODE_* setting is configuration until evidence says otherwise.
    expect(isScrubbedClaudeVar("CLAUDE_CODE_SOME_FUTURE_SETTING")).toBe(false);
  });

  test("the launch command unsets the markers and nothing a backend needs", () => {
    expect(scrubbedNames(inherited)).toEqual([
      "CLAUDECODE",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN",
      "CLAUDE_CODE_SESSION_ID",
      "ORCA_AGENT_HOOK_PORT",
    ]);
    const spec = buildLaunch(
      { claudeBin: "/fake/claude", daemonUrl: "http://127.0.0.1:1", home: "/tmp/ccx", scrubEnv: inherited },
      { id: "thr_x", cwd: "/tmp" },
      { kind: "new" },
    );
    const unset = spec.cmd.flatMap((arg, i) => (spec.cmd[i - 1] === "-u" ? [arg] : []));
    for (const name of KEEP) expect(unset).not.toContain(name);
    expect(unset).toContain("CLAUDE_CODE_SESSION_ID");
  });

  test("the tmux server env keeps backend settings and drops markers, ORCA_* and TMUX", () => {
    const env = tmuxClientEnv(inherited);
    for (const name of KEEP) expect(env[name]).toBe(inherited[name as keyof typeof inherited]);
    for (const name of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "ORCA_AGENT_HOOK_PORT", "TMUX", "TMUX_PANE"]) {
      expect(env[name]).toBeUndefined();
    }
  });
});

describe("UTF-8 locale for a daemon started by launchd", () => {
  const has = (names: string[]) => (name: string) => names.includes(name);

  test("no locale at all: the Mac's region when the system has it in UTF-8", () => {
    expect(utf8LocaleEnv({}, { appleLocale: "vi_VN", hasLocale: has(["vi_VN.UTF-8", "en_US.UTF-8"]) })).toEqual({
      LANG: "vi_VN.UTF-8",
    });
    expect(utf8LocaleEnv({}, { appleLocale: "de_DE@calendar=gregorian", hasLocale: has(["de_DE.UTF-8"]) })).toEqual({
      LANG: "de_DE.UTF-8",
    });
  });

  test("a region with no UTF-8 locale on the system, or none at all: en_US.UTF-8", () => {
    expect(utf8LocaleEnv({}, { appleLocale: "en_VN", hasLocale: has(["en_US.UTF-8"]) })).toEqual({
      LANG: "en_US.UTF-8",
    });
    expect(utf8LocaleEnv({}, { appleLocale: undefined, hasLocale: has([]) })).toEqual({ LANG: "en_US.UTF-8" });
    expect(utf8LocaleEnv({}, { appleLocale: "../../etc", hasLocale: () => true })).toEqual({ LANG: "en_US.UTF-8" });
  });

  test("a script in the region is dropped; empty values count as unset", () => {
    expect(utf8LocaleEnv({}, { appleLocale: "zh-Hans_CN", hasLocale: has(["zh_CN.UTF-8"]) })).toEqual({
      LANG: "zh_CN.UTF-8",
    });
    expect(utf8LocaleEnv({ LANG: "", LC_ALL: "" }, { appleLocale: undefined, hasLocale: has([]) })).toEqual({
      LANG: "en_US.UTF-8",
    });
  });

  test("a locale the user chose is left alone", () => {
    const any = { appleLocale: "vi_VN", hasLocale: () => true };
    expect(utf8LocaleEnv({ LANG: "fr_FR.UTF-8" }, any)).toEqual({});
    expect(utf8LocaleEnv({ LC_CTYPE: "UTF-8" }, any)).toEqual({});
    expect(utf8LocaleEnv({ LC_ALL: "C" }, any)).toEqual({});
  });
});
