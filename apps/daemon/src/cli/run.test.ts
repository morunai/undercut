import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { tempDir } from "../testing";
import { EXIT, runCli } from "./run";
import { TOKEN_USAGE } from "./token";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, out, err };
}

describe("ccx cli", () => {
  test("help is the default; topic help", async () => {
    const c = capture();
    expect(await runCli([], c.io)).toBe(0);
    expect(c.out.join("\n")).toContain("usage: ccx");
    expect(await runCli(["help", "thread"], c.io)).toBe(0);
    expect(c.out.at(-1)).toContain("usage: ccx thread");
    expect(await runCli(["thread", "fork", "--help"], c.io)).toBe(0);
    expect(c.out.at(-1)).toContain("usage: ccx thread");
    expect(await runCli(["help", "token"], c.io)).toBe(0);
    expect(c.out.at(-1)).toBe(TOKEN_USAGE);
    expect(c.out.join("\n")).not.toContain("print the token file path");
  });

  test("version", async () => {
    const c = capture();
    expect(await runCli(["version"], c.io)).toBe(0);
    expect(c.out).toEqual([pkg.version]);
  });

  test("unknown commands exit 64", async () => {
    const c = capture();
    expect(await runCli(["bogus"], c.io)).toBe(EXIT.usage);
    expect(c.err.join("\n")).toContain('unknown command "bogus"');
    expect(await runCli(["thread", "bogus"], c.io)).toBe(EXIT.usage);
    expect(await runCli(["thread", "list", "--bogus"], c.io)).toBe(EXIT.usage);
  });

  test("daemon delegates to the injected runner", async () => {
    const c = capture();
    expect(await runCli(["daemon"], c.io)).toBe(EXIT.notImplemented);
    const env = { CCX_HOME: "/x" };
    let seen: unknown;
    const runDaemon = async (opts: { env: unknown }) => {
      seen = opts.env;
      return 0;
    };
    expect(await runCli(["daemon"], c.io, { env, runDaemon })).toBe(0);
    expect(seen).toBe(env);
    expect(await runCli(["daemon", "extra"], c.io, { runDaemon })).toBe(EXIT.usage);
  });

  test("bin entry runs under bun", () => {
    const main = join(import.meta.dir, "main.ts");
    const res = Bun.spawnSync(["bun", main, "version"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString().trim()).toBe(pkg.version);
  });

  test("bin entry: unreachable daemon exits 69 with a hint", () => {
    const home = tempDir("bin-");
    Bun.spawnSync(["bun", join(import.meta.dir, "main.ts"), "token"], { env: { ...process.env, CCX_HOME: home } });
    const res = Bun.spawnSync(["bun", join(import.meta.dir, "main.ts"), "thread", "list"], {
      env: { ...process.env, CCX_HOME: home, CCX_DAEMON_URL: "http://127.0.0.1:1" },
    });
    // No token yet: the CLI never creates it (the daemon does).
    expect(res.exitCode).toBe(EXIT.unavailable);
    expect(res.stderr.toString()).toContain("no token at");
  });
});
