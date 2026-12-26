/** What Codex needs before a thread can start with it, each with its own reason. Never the real codex. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Prerequisites } from "@ccx/protocol";
import { AgentsInfo } from "./agents-info";
import type { ExecLike } from "./install/doctor";
import { type CodexOptions, checkCodex } from "./install/prereqs";
import { fakeCodexBin, tempDir } from "./testing";

const dir = tempDir("codex-bin-");
writeFileSync(join(dir, "codex"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });

/** A Codex that says this version and whether it is signed in. */
function codex(version: string, signedIn: boolean, over: Partial<CodexOptions> = {}): CodexOptions & { ran: string[] } {
  const ran: string[] = [];
  const exec: ExecLike = async (argv, opts) => {
    // Always told whose Codex: without it, it would be the one of whoever started this process.
    expect(opts?.env).toEqual({ CODEX_HOME: "/nope" });
    ran.push(argv.slice(1).join(" "));
    if (argv[1] === "--version") return { code: 0, stdout: `codex-cli ${version}\n`, stderr: "" };
    return { code: signedIn ? 0 : 1, stdout: "", stderr: signedIn ? "Logged in using ChatGPT\n" : "Not logged in\n" };
  };
  return {
    path: dir,
    codexBin: "codex",
    env: { CODEX_HOME: "/nope" },
    exec,
    wantsAccount: async () => true,
    ran,
    ...over,
  };
}

describe("whether Codex is ready", () => {
  test("not installed", async () => {
    const c = codex("0.177.4", true, { path: tempDir("no-codex-") });
    expect(await checkCodex(c)).toEqual({ ready: false, reason: expect.stringContaining("not installed") });
    expect(c.ran).toEqual([]);
  });

  test("too old: says both versions, and is not asked for its account", async () => {
    const c = codex("0.176.9", true);
    expect(await checkCodex(c)).toEqual({
      ready: false,
      version: "0.176.9",
      reason: "Update Codex: 0.176.9 is installed, Undercut needs 0.177.0 or newer.",
    });
    expect(c.ran).toEqual(["--version"]);
  });

  test("signed out", async () => {
    const reason = expect.stringContaining("not signed in");
    expect(await checkCodex(codex("0.177.4", false))).toEqual({ ready: false, version: "0.177.4", reason });
  });

  test("ready: signed in, newer than tested, or with a model provider that needs no account", async () => {
    expect(await checkCodex(codex("0.177.4", true))).toEqual({ ready: true, version: "0.177.4" });
    expect(await checkCodex(codex("0.200.1", true))).toEqual({ ready: true, version: "0.200.1" });
    const own = codex("0.177.4", false, { wantsAccount: async () => false });
    expect(await checkCodex(own)).toEqual({ ready: true, version: "0.177.4" });
  });

  test("nothing to find out: Codex asks in its terminal", async () => {
    const wantsAccount = () => Promise.reject(new Error("no answer"));
    expect((await checkCodex(codex("0.177.4", false, { wantsAccount }))).ready).toBe(true);
  });

  test("the tests' own codex is the fake one, and its folder is not the user's", () => {
    expect(fakeCodexBin()).toEndWith("fixtures/fake-codex");
    expect(process.env.CODEX_HOME).toStartWith(process.env.CCX_TEST_ROOT as string);
    expect(Object.keys(process.env).filter((k) => /^(CODEX|OPENAI)_/.test(k))).toEqual(["CODEX_HOME"]);
  });
});

describe("the list of agents", () => {
  const tool = { ok: true, problem: undefined };
  const all = (over: object = {}) =>
    ({
      tmux: tool,
      claude: { ...tool, version: "2.1.357", signedIn: true },
      git: tool,
      ...over,
    }) as unknown as Prerequisites;
  const list = (p: Prerequisites | undefined, ready = true) =>
    new AgentsInfo({
      prerequisites: { get: () => p, refresh: async () => p as Prerequisites },
      codex: async () => (ready ? { ready, version: "0.177.4" } : { ready, reason: "Not here." }),
    });

  test("names what each can do; Codex has nothing that only Claude Code has", async () => {
    const agents = list(all());
    expect(agents.current().map((a) => a.ready)).toEqual([true, false]);
    const [claude, codex] = await agents.refresh();
    expect(claude).toMatchObject({ id: "claude", name: "Claude", ready: true, version: "2.1.357" });
    expect(codex).toMatchObject({ id: "codex", name: "Codex", ready: true, version: "0.177.4" });
    expect(claude?.features).toContain("skipPermissions");
    expect(codex?.features).not.toContain("skipPermissions");
    expect(codex?.features.every((f) => claude?.features.includes(f))).toBe(true);
  });

  test("without tmux neither starts, and the reason is tmux", async () => {
    const agents = await list(all({ tmux: { ok: false, problem: "No tmux." } })).refresh();
    expect(agents.map((a) => [a.ready, a.reason])).toEqual([
      [false, "No tmux."],
      [false, "No tmux."],
    ]);
  });

  test("Claude is not refused before anybody has looked", () => {
    expect(list(undefined).current()[0]).toMatchObject({ id: "claude", ready: true });
  });
});
