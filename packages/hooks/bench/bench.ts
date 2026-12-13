#!/usr/bin/env bun
// Cold-start latency benchmark for hook transport candidates.
// Usage: bun bench/bench.ts [runs]
// Uses a temp CCX_HOME + fake token and a local mock daemon; never touches ~/.ccx.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runs = Number(process.argv[2] ?? 40);
const root = resolve(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "ccx-bench-"));
writeFileSync(join(work, "token"), "benchtoken0123456789\n", { mode: 0o600 });

const compiled = join(work, "ccx-hook-compiled");
const build = Bun.spawnSync(
  ["bun", "build", "--compile", "--minify", join(root, "bench/candidates/hook.ts"), "--outfile", compiled],
  { stdout: "ignore", stderr: "pipe" },
);
if (build.exitCode !== 0) console.error("compile failed:", build.stderr.toString());

// The mock daemon must live in another process: spawnSync blocks this event loop.
const daemon = Bun.spawn(["bun", join(root, "bench/mock-daemon.ts")], { stdout: "pipe", stderr: "inherit" });
const reader = daemon.stdout.getReader();
const port = Number(new TextDecoder().decode((await reader.read()).value).trim());

const payload = Buffer.from(
  JSON.stringify({
    session_id: "00000000-0000-0000-0000-000000000000",
    transcript_path: "/tmp/x.jsonl",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls -la", description: "list" },
  }),
);

const candidates: [string, string[]][] = [
  ["baseline /usr/bin/true", ["/usr/bin/true"]],
  ["sh + curl (bin/ccx-hook)", [join(root, "bin/ccx-hook"), "PreToolUse"]],
  ["same script under /bin/dash", ["/bin/dash", join(root, "bin/ccx-hook"), "PreToolUse"]],
  ["bun script (bun hook.ts)", ["bun", join(root, "bench/candidates/hook.ts"), "PreToolUse"]],
];
if (existsSync(compiled)) candidates.push(["bun --compile binary", [compiled, "PreToolUse"]]);

function runOnce(cmd: string[], env: Record<string, string>) {
  const t0 = performance.now();
  const r = Bun.spawnSync(cmd, { stdin: payload, stdout: "pipe", stderr: "pipe", env });
  const dt = performance.now() - t0;
  if (r.exitCode !== 0 || r.stdout.length || r.stderr.length)
    throw new Error(`${cmd[0]} exit=${r.exitCode} stdout=${r.stdout.length}B stderr=${r.stderr.length}B`);
  return dt;
}

// Candidates are sampled round-robin so background load affects all equally.
function measureAll(env: Record<string, string>) {
  const times = candidates.map(() => [] as number[]);
  for (let i = 0; i < runs + 3; i++)
    candidates.forEach(([, cmd], c) => {
      const dt = runOnce(cmd, env);
      if (i >= 3) times[c]?.push(dt);
    });
  return times.map((t) => {
    t.sort((a, b) => a - b);
    const q = (p: number) => t[Math.min(t.length - 1, Math.floor(p * t.length))] ?? 0;
    return { mean: t.reduce((a, b) => a + b, 0) / t.length, p50: q(0.5), p95: q(0.95), min: t[0] ?? 0 };
  });
}

const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work, CCX_HOME: work, CCX_THREAD_ID: "t_bench" };
const scenarios: [string, Record<string, string>][] = [
  ["daemon up", { ...baseEnv, CCX_DAEMON_URL: `http://127.0.0.1:${port}` }],
  ["daemon down (conn refused)", { ...baseEnv, CCX_DAEMON_URL: "http://127.0.0.1:9" }],
];
const fmt = (n: number) => n.toFixed(1).padStart(6);
console.log(`runs=${runs} per candidate (after 3 warmups, interleaved), wall time per invocation incl. spawn, ms`);
for (const [sname, env] of scenarios) {
  console.log(`\n## ${sname}`);
  console.log(`| candidate | mean | p50 | p95 | min |\n|---|---:|---:|---:|---:|`);
  const stats = measureAll(env);
  for (const [i, [name]] of candidates.entries()) {
    const s = stats[i];
    if (!s) continue;
    console.log(`| ${name} | ${fmt(s.mean)} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.min)} |`);
  }
}
daemon.kill();
rmSync(work, { recursive: true, force: true });
