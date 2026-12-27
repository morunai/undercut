#!/usr/bin/env bun
/**
 * What the short programs around the daemon cost (docs/perf/daemon.md, "Hooks and start-up"): the hook and the
 * statusline that Claude Code runs for every command and every few lines of a reply, the MCP server of each session,
 * and the CLI. Wall time until the program exits, and the CPU of it and everything it started.
 *
 *   bun scripts/perf/process-cost.ts [--runs 60] [--bin dist/ccxd]… [--json]
 *
 * Hooks run as Claude Code runs them: `/bin/sh -c <command of launch-settings.json>`, once through ccx-relay and once
 * with the shell scripts and curl; and without a shell, as a claude that knows `args` runs them. Every candidate in turn, so that other work on the Mac hits all alike. Isolated:
 * a temp CCX_HOME, a mock daemon in a process of its own.
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  LAUNCH_STATUSLINE_CMD,
  launchHook,
  launchHookCommand,
  launchStatuslineCommand,
} from "../../packages/hooks/src/installer";
import { percentile, round, usage } from "./usage";

const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "60" },
    bin: { type: "string", multiple: true, default: [] },
    json: { type: "boolean", default: false },
  },
});
const ROOT = resolve(import.meta.dir, "..", "..");
const HOOKS = join(ROOT, "packages/hooks/bin");
const WARM_UP = 3;

const work = mkdtempSync(join(tmpdir(), "ccx-cost-"));
const own = join(work, "own"); // a home whose user has a statusline
const alone = join(work, "alone");
for (const dir of [work, own]) {
  await Bun.write(join(dir, "token"), "benchtoken0123456789\n");
}
writeFileSync(join(own, LAUNCH_STATUSLINE_CMD), "cat >/dev/null; printf 'ctx 12%%'\n");
for (const name of ["ccx-hook", "ccx-statusline"]) {
  await Bun.write(join(alone, name), "");
  copyFileSync(join(HOOKS, name), join(alone, name));
}

const daemon = Bun.spawn([process.execPath, join(ROOT, "packages/hooks/bench/mock-daemon.ts")], { stdout: "pipe" });
const port = Number(new TextDecoder().decode((await daemon.stdout.getReader().read()).value));
const env = (home: string) => ({
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: home,
  CCX_HOME: home,
  CCX_THREAD_ID: "thr_cost",
  CCX_LAUNCH_HOOKS: "1",
  CCX_DAEMON_URL: `http://127.0.0.1:${port}`,
  LANG: "en_US.UTF-8",
  TMPDIR: tmpdir(),
});

/** About what a finished `Bash` call reports. */
const small = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: "x".repeat(1500) });
const large = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: "x".repeat(30_000) });
const mcp = [
  { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } },
  { method: "notifications/initialized" },
  { id: 2, method: "tools/list" },
];
(mcp[0]?.params as Record<string, unknown>).clientInfo = { name: "cost", version: "1" };
const mcpInput = mcp.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join("");

interface Candidate {
  name: string;
  argv: string[];
  stdin: string;
  home?: string;
  /** Printed when the run did what it should. */
  prints?: string;
}
const relay = { binDir: HOOKS, shell: "/bin/dash", perl: "/usr/bin/perl" };
const curl = { binDir: alone, shell: "/bin/dash" };
const sh = (command: string) => ["/bin/sh", "-c", command];
const exec = (event: string) => {
  const { command, args = [] } = launchHook(relay, event, true);
  return [command, ...args];
};
const candidates: Candidate[] = [
  { name: "/bin/sh alone", argv: sh(":"), stdin: small },
  { name: "hook, sh + curl", argv: sh(launchHookCommand(curl, "PostToolUse")), stdin: small },
  { name: "hook, ccx-relay", argv: sh(launchHookCommand(relay, "PostToolUse")), stdin: small },
  { name: "hook, ccx-relay without a shell", argv: exec("PostToolUse"), stdin: small },
  { name: "hook 30 KB, sh + curl", argv: sh(launchHookCommand(curl, "PostToolUse")), stdin: large },
  { name: "hook 30 KB, ccx-relay", argv: sh(launchHookCommand(relay, "PostToolUse")), stdin: large },
  { name: "statusline, sh + curl", argv: sh(launchStatuslineCommand(curl)), stdin: small },
  { name: "statusline, ccx-relay", argv: sh(launchStatuslineCommand(relay)), stdin: small },
  {
    name: "statusline + user's own, sh + curl",
    argv: sh(launchStatuslineCommand(curl)),
    stdin: small,
    home: own,
    prints: "ctx 12%",
  },
  {
    name: "statusline + user's own, ccx-relay",
    argv: sh(launchStatuslineCommand(relay)),
    stdin: small,
    home: own,
    prints: "ctx 12%",
  },
  ...args.bin.flatMap((bin) => [
    { name: `${bin} version`, argv: [resolve(bin), "version"], stdin: "", prints: "." },
    // Answers and ends with its stdin.
    { name: `${bin} mcp, until its tools are listed`, argv: [resolve(bin), "mcp"], stdin: mcpInput, prints: "tools" },
  ]),
];

const wall = candidates.map((): number[] => []);
const cpu = candidates.map((): number[] => []);
try {
  for (let i = 0; i < Number(args.runs) + WARM_UP; i++) {
    for (const [c, { name, argv, stdin, home, prints }] of candidates.entries()) {
      const before = usage(process.pid).childCpuMs;
      const at = performance.now();
      const r = Bun.spawnSync(argv, {
        stdin: Buffer.from(stdin),
        stdout: "pipe",
        stderr: "pipe",
        env: env(home ?? work),
      });
      const ms = performance.now() - at;
      const out = r.stdout.toString();
      if (r.exitCode !== 0 || r.stderr.length > 0 || (prints ? !out.includes(prints) : out !== "")) {
        throw new Error(`${name}: exit ${r.exitCode}, printed ${out.slice(0, 200)}${r.stderr}`);
      }
      // Missing for "statusline, sh + curl": curl, which it leaves in the background, and what it waited for (mktemp,
      // cat) before it became the user's command.
      if (i < WARM_UP) continue;
      wall[c]?.push(ms);
      cpu[c]?.push(usage(process.pid).childCpuMs - before);
    }
  }
} finally {
  daemon.kill();
  rmSync(work, { recursive: true, force: true });
}

const rows = candidates.map(({ name }, c) => ({
  program: name,
  "wall p50 ms": round(percentile(wall[c] ?? [], 50), 2),
  "wall p95 ms": round(percentile(wall[c] ?? [], 95), 2),
  "CPU p50 ms": round(percentile(cpu[c] ?? [], 50), 2),
}));
if (args.json) console.log(JSON.stringify({ loadAverage: loadavg()[0], rows }, null, 2));
else {
  console.log(`${args.runs} runs of each, load average ${round(loadavg()[0] ?? 0)}\n`);
  console.log("| Program | wall p50 | wall p95 | CPU p50 |\n|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.program} | ${r["wall p50 ms"]} ms | ${r["wall p95 ms"]} ms | ${r["CPU p50 ms"]} ms |`);
  }
}
