#!/usr/bin/env bun
// Overhead of ccx-statusline vs running the original statusline command directly.
// Usage: bun bench/statusline-bench.ts [runs]. Temp CCX_HOME + fake token; never touches ~/.ccx.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runs = Number(process.argv[2] ?? 60);
const root = resolve(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "ccx-slbench-"));
writeFileSync(join(work, "token"), "benchtoken0123456789\n", { mode: 0o600 });
const orig = "cat >/dev/null; printf 'Opus 4 | ctx 12%%'";
writeFileSync(join(work, "statusline.original.cmd"), `${orig}\n`);

const daemon = Bun.spawn(["bun", join(root, "bench/mock-daemon.ts")], { stdout: "pipe", stderr: "inherit" });
const port = Number(new TextDecoder().decode((await daemon.stdout.getReader().read()).value).trim());
const input = Buffer.from(
  JSON.stringify({ model: { display_name: "Opus" }, cwd: "/tmp", cost: { total_cost_usd: 0.42 } }),
);

const cands: [string, string[]][] = [
  ["original directly (/bin/sh -c)", ["/bin/sh", "-c", orig]],
  ["ccx-statusline under /bin/sh", ["/bin/sh", join(root, "bin/ccx-statusline")]],
  ["ccx-statusline under /bin/dash", ["/bin/dash", join(root, "bin/ccx-statusline")]],
];
const scenarios: [string, string][] = [
  ["daemon up", `http://127.0.0.1:${port}`],
  ["daemon down", "http://127.0.0.1:9"],
];
console.log(`runs=${runs}, wall ms until the statusline process exits (what Claude Code waits for)`);
for (const [sname, url] of scenarios) {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work, CCX_HOME: work, CCX_DAEMON_URL: url };
  const times = cands.map(() => [] as number[]);
  for (let i = 0; i < runs + 3; i++)
    cands.forEach(([, cmd], c) => {
      const t0 = performance.now();
      const r = Bun.spawnSync(cmd, { stdin: input, env, stdout: "pipe" });
      const dt = performance.now() - t0;
      if (r.stdout.toString() !== "Opus 4 | ctx 12%") throw new Error(`bad output from ${cmd.join(" ")}`);
      if (i >= 3) times[c]?.push(dt);
    });
  console.log(`\n## ${sname}\n| command | mean | p50 | p95 |\n|---|---:|---:|---:|`);
  cands.forEach(([name], c) => {
    const t = (times[c] ?? []).sort((a, b) => a - b);
    const q = (p: number) => t[Math.min(t.length - 1, Math.floor(p * t.length))] ?? 0;
    console.log(
      `| ${name} | ${(t.reduce((a, b) => a + b, 0) / t.length).toFixed(1)} | ${q(0.5).toFixed(1)} | ${q(0.95).toFixed(1)} |`,
    );
  });
}
daemon.kill();
rmSync(work, { recursive: true, force: true });
