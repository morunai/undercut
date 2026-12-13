import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { runDaemon } from "./daemon";
import { runCli } from "./run";

test("`ccx daemon` serves until aborted, prints the token path but never the token", async () => {
  const home = join(tempDir("cli-daemon-"), "ccx");
  const port = String(40_000 + Math.floor(Math.random() * 20_000));
  const out: string[] = [];
  const abort = new AbortController();
  const env = { ...process.env, CCX_HOME: home, CCX_PORT: port };
  const done = runCli(
    ["daemon"],
    { out: (l) => out.push(l), err: (l) => out.push(l) },
    {
      env,
      runDaemon,
      signal: abort.signal,
    },
  );
  const deadline = Date.now() + 5000;
  while (!out.some((l) => l.startsWith("recovery:")) && Date.now() < deadline) await Bun.sleep(20);
  // Warnings (e.g. no ~/.claude/projects yet) may come first.
  expect(out).toContain(`ccx daemon http://127.0.0.1:${port} (token file ${join(home, "token")})`);
  const token = readFileSync(join(home, "token"), "utf8").trim();
  const health = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { authorization: `Bearer ${token}` } });
  expect(health.status).toBe(200);
  abort.abort();
  expect(await done).toBe(0);
  expect(out.join("\n")).not.toContain(token);
  expect(out.at(-1)).toContain("stopped");
});
