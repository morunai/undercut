#!/usr/bin/env bun
/**
 * Performance scenarios in the real app: scroll, type, switch tabs, with a sidebar full of threads.
 *
 *   bun apps/macos/scripts/bench.ts <ccx.app> [--save <file>] [--compare <file>] [--threads 40] [--quick]
 *     --quick          without "after use" (80 tabs opened and closed)
 *     --only <text>    only the scenarios with this in their name
 *     --why <file>     writes who asked for the layouts, as stack traces
 *     --sample <dir>   writes a profile (`sample`) of each scenario; its CPU numbers are then too high
 *
 * The app must be a Debug build with optimisation on (apps/macos/README.md, "Performance"). It runs isolated
 * (run-isolated.sh) with a home of its own and stand-ins for Claude, shows its window for about a minute without taking
 * the keyboard, and is removed again. What the numbers mean is said in CcxMac/App/Bench.swift.
 *
 * Exits with 1 when a scenario goes over its limit, or got clearly worse than the results in `--compare`.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Result = {
  name: string;
  cpu: number;
  all?: number;
  layouts: number;
  dropped: number;
  worst: number;
  memory: number;
  work?: number;
  wakeups?: number;
};
type Limit = Partial<Record<"cpu" | "layouts" | "dropped" | "worst" | "memory" | "work", number>>;

/** Layouts are the same on every Mac, so their limits are tight; instructions nearly so. CPU and refreshes only catch what is far off. */
const LIMITS: Record<string, Limit> = {
  idle: { cpu: 8, layouts: 5 },
  "8 threads working": { cpu: 15, layouts: 10 },
  "idle after a turn": { cpu: 5, layouts: 5 },
  "a burst of updates": { cpu: 60, work: 1200 },
  // Drawn as one picture by the GPU, a terminal costs about 120 MB more.
  "scroll a program": { cpu: 60, layouts: 5, dropped: 10, memory: 150 },
  "scroll, 8 threads working": { cpu: 65, layouts: 10, dropped: 10 },
  "scroll a program, after use": { cpu: 60, layouts: 5, dropped: 10 },
  "scroll a shell's history": { cpu: 60, layouts: 5, dropped: 10 },
  "a program that keeps printing": { cpu: 25, layouts: 5, dropped: 5 },
  typing: { cpu: 25, layouts: 5, dropped: 5 },
  "scroll the sidebar": { cpu: 80, dropped: 15 },
  "a chat at rest": { cpu: 8, layouts: 5 },
  "scroll a chat": { cpu: 75, layouts: 150, dropped: 15 },
  "read a chat": { cpu: 75, layouts: 220, dropped: 15 },
  "a chat, notch by notch": { cpu: 40, layouts: 120, dropped: 20 },
  "open a chat": { cpu: 85, worst: 200 },
  // About 190, or 290 in some runs of the same build: then the pane around the chat is laid out as well.
  "a reply streams into a chat": { cpu: 75, layouts: 350, dropped: 25 },
  "switch tabs": { cpu: 90, worst: 150 },
};

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const save = option("--save");
const compare = option("--compare");
const only = option("--only");
const why = option("--why");
const samples = option("--sample");
const threads = Number(option("--threads") ?? 40);
const quick = args.includes("--quick");
const app = resolve(args.find((a) => !a.startsWith("--")) ?? "");
if (!existsSync(join(app, "Contents/MacOS/ccx"))) {
  console.error("usage: bench.ts <ccx.app> [--save <file>] [--compare <file>] [--threads 40] [--quick]");
  process.exit(2);
}

// One at a time: two would share the screen, the port and the processor.
const lock = join(tmpdir(), "ccx-bench.lock");
const alive = (pid: number) => spawnSync("kill", ["-0", String(pid)]).status === 0;
for (;;) {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    break;
  } catch {
    if (existsSync(lock) && !alive(Number(readFileSync(lock, "utf8")))) rmSync(lock, { force: true });
    else await Bun.sleep(1000);
  }
}
process.on("exit", () => rmSync(lock, { force: true }));

const PORT = "47913";
const LABEL = "dev.ccx.daemon.bench";
const SOCKET = "ccx-bench";
const root = realpathSync(mkdtempSync(join(tmpdir(), "ccx-bench-")));
const state = join(root, "state");
const home = join(root, "home");
const repo = join(home, "shop");
const isolated = join(import.meta.dir, "run-isolated.sh");
const url = `http://127.0.0.1:${PORT}`;

// Nothing of a session this runs in may lead to the installed daemon.
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env))
  if (v !== undefined && !/^(CCX_|CLAUDE|ANTHROPIC|OPENAI|CODEX|TMUX)/.test(k)) env[k] = v;
Object.assign(env, { CCX_PORT: PORT, CCX_ISOLATED_LABEL: LABEL, CCX_ISOLATED_SOCKET: SOCKET });

const defaults = `dev.ccx.mac.${LABEL}.${PORT}`;
const sleep = (ms: number) => Bun.sleep(ms);
async function until<T>(what: string, get: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = await Promise.resolve(get()).catch(() => undefined);
    if (v) return v;
  }
  throw new Error(`waited too long for ${what}`);
}

const running = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

function standIns(): void {
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  // Draws like Claude Code: the whole screen for each step of the wheel, with the caret hidden meanwhile.
  writeFileSync(
    join(home, "screen.ts"),
    `const words = "the cart total reads every item once and keeps rounding until all rows add up".split(" ");
let seed = 7;
const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const lines = Array.from({ length: 3000 }, (_, i) => \`\\x1b[3\${(i % 7) + 1}m\${i}\\x1b[0m \` +
  Array.from({ length: 4 + rnd(16) }, () => (rnd(5) ? words[rnd(14)] : \`\\x1b[1m\${words[rnd(14)]}\\x1b[0m\`)).join(" "));
let top = 2000;
const draw = () => process.stdout.write("\\x1b[?25l\\x1b[H" + lines.slice(top, top + process.stdout.rows - 1).map((l) => l + "\\x1b[K").join("\\r\\n") + "\\r\\n> \\x1b[K\\x1b[?25h");
process.stdin.setRawMode(true);
process.stdout.write("\\x1b[?1049h\\x1b[?1003h\\x1b[?1006h");
draw();
process.stdout.on("resize", draw);
process.stdin.on("data", (d) => {
  const s = d.toString();
  const n = s.split("[<64;").length - s.split("[<65;").length;
  if (n) { top = Math.max(0, Math.min(2900, top - n)); draw(); }
});
`,
  );
  writeFileSync(
    join(home, "stream.ts"),
    `let i = 0;
setInterval(() => { process.stdout.write(\`\\x1b[?25l\\r\\x1b[K\\x1b[33m*\\x1b[0m Working (\${++i} steps)\\x1b[?25h\`); if (i % 10 === 0) console.log("\\r\\nstep", i); }, 50);
`,
  );
  // An idle Claude that says it is signed in.
  writeFileSync(join(home, "bin/claude"), "#!/bin/sh\nprintf '❯ '\nwhile IFS= read -r l; do printf '❯ '; done\n");
  chmodSync(join(home, "bin/claude"), 0o755);
}

function send(pid: number, command: string): void {
  const js = `ObjC.import("Foundation"); $.NSDistributedNotificationCenter.defaultCenter.postNotificationNameObjectUserInfoDeliverImmediately("dev.ccx.mac.automation", ${JSON.stringify(`isolated:${pid}:${command}`)}, $(), true)`;
  spawnSync("osascript", ["-l", "JavaScript", "-e", js], { stdio: "ignore" });
}

async function bench(): Promise<Result[]> {
  standIns();
  for (const [key, type, value] of [
    ["term.fontSize", "-float", "14"],
    ["term.backgroundOpacity", "-float", "0.7"],
    ["term.backgroundBlur", "-float", "8"],
  ] as const)
    spawnSync("defaults", ["write", defaults, key, type, value]);

  let log = "";
  const child = spawn(isolated, [app, state], {
    env: {
      ...env,
      CCX_DAEMON_HOME: home,
      CCX_CLAUDE_BIN: join(home, "bin/claude"),
      CCX_AUTOMATION_BACKGROUND: "1",
      CCX_AUTOMATION_SIZE: "1440x880",
    },
  });
  const samplers = new Map<string, ChildProcess>();
  if (samples) mkdirSync(samples, { recursive: true });
  child.stdout.on("data", (d) => {
    log += d;
    const name = samples && /BENCH start (.*)/.exec(String(d))?.[1];
    if (!name) return;
    const file = join(samples, `${name.replace(/\W+/g, "-")}.txt`);
    samplers.set(file, spawn("sample", [String(child.pid), "1", "-file", file], { stdio: "ignore" }));
  });
  child.stderr.on("data", (d) => (log += d));
  const pid = child.pid as number;
  try {
    const token = await until("the daemon", () => {
      const f = join(state, "home/token");
      return existsSync(f) && readFileSync(f, "utf8").trim();
    });
    const api = async <T>(method: string, path: string, body?: object): Promise<T> => {
      const r = await fetch(url + path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    };
    await until("its answer", () => api("GET", "/v1/state"));
    const project = await api<{ id?: string; project?: { id: string } }>("POST", "/v1/projects", { repoPath: repo });
    const projectId = project.project?.id ?? project.id;
    const make = async (title: string, kind = "terminal") => {
      const t = await api<{ id?: string; thread?: { id: string } }>("POST", "/v1/threads", { projectId, title, kind });
      return (t.thread?.id ?? t.id) as string;
    };
    const [screen, shell, stream, chat] = [
      await make("Fix the cart"),
      await make("Shell"),
      await make("Dev server"),
      await make("Checkout chat", "task"),
    ];
    const others: string[] = [];
    for (let i = 0; i < threads; i++) others.push(await make(`Thread number ${i + 1}`));

    send(pid, "finish-onboarding");
    const type = (id: string, text: string) =>
      spawnSync("tmux", ["-L", SOCKET, "send-keys", "-t", `=ccx:=${id}`, text, "Enter"], { env });
    for (const id of [screen, shell, stream, chat]) {
      send(pid, `open-thread:${id}`);
      await sleep(900);
    }
    type(screen, `clear; exec '${process.execPath}' '${home}/screen.ts'`);
    type(stream, `clear; exec '${process.execPath}' '${home}/stream.ts'`);
    type(shell, "clear; seq 1 20000");
    // On top for the time of the run: a covered window is not drawn.
    send(pid, "raise");
    await sleep(2000);

    const plan = join(root, "plan.json");
    writeFileSync(plan, JSON.stringify({ screen, shell, stream, chat, others, churn: quick ? 0 : 80, only, why: !!why }));
    send(pid, `bench:${plan}`);
    await until("the scenarios", () => /BENCH (done|failed)/.test(log) || child.exitCode !== null, 120_000);
    send(pid, `picture:${join(tmpdir(), "ccx-bench.png")}`);
    await sleep(500);
    // `sample` needs the app until it has written its file, and can hang for good: it is not left behind.
    for (const end = Date.now() + 20_000; Date.now() < end && [...samplers.values()].some(running); ) await sleep(200);
  } finally {
    for (const s of samplers.values()) if (running(s)) s.kill("SIGKILL");
    for (const file of samplers.keys()) if (!existsSync(file)) console.error(`no profile: ${file}`);
    child.kill();
    await sleep(500);
    spawnSync(isolated, ["--clean", state], { env, stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
  if (why) writeFileSync(why, log.slice(log.indexOf("BENCH start")));
  notes.push(...(log.match(/^BENCH open terminals.*$/gm) ?? []).map((l) => l.slice(6)));
  return log
    .split("\n")
    .filter((l) => l.startsWith("BENCH {"))
    .map((l) => JSON.parse(l.slice(6)) as Result);
}

const notes: string[] = [];
const results = await bench();
for (const note of notes) console.log(note);
const before: Result[] = compare ? JSON.parse(readFileSync(compare, "utf8")) : [];
const problems: string[] = [];
for (const name of Object.keys(LIMITS))
  if (!results.some((r) => r.name === name) && !only && !(quick && name.endsWith("after use"))) problems.push(`${name}: did not run`);

const cell = (v: unknown, n: number) => String(v).padStart(n);
console.log(`${"".padEnd(32)}${cell("cpu %", 8)}${cell("all %", 8)}${cell("layouts/s", 11)}${cell("dropped %", 11)}${cell("worst ms", 10)}${cell("MB", 6)}${cell("Minstr/s", 10)}${cell("wakes/s", 9)}`);
for (const r of results) {
  const over = Object.entries(LIMITS[r.name] ?? {}).filter(([k, max]) => (r[k as keyof Limit] ?? 0) > max);
  for (const [k, max] of over) problems.push(`${r.name}: ${k} ${r[k as keyof Limit]}, the limit is ${max}`);
  const was = before.find((b) => b.name === r.name);
  if (was && r.cpu > was.cpu * 1.3 + 3) problems.push(`${r.name}: cpu ${r.cpu}, was ${was.cpu}`);
  if (was?.work && r.work && r.work > was.work * 1.3 + 10) problems.push(`${r.name}: Minstr/s ${r.work}, was ${was.work}`);
  if (was && r.layouts > was.layouts * 1.5 + 5) problems.push(`${r.name}: layouts ${r.layouts}, was ${was.layouts}`);
  console.log(
    `${r.name.padEnd(32)}${cell(r.cpu, 8)}${cell(r.all ?? "", 8)}${cell(r.layouts, 11)}${cell(r.dropped, 11)}${cell(r.worst, 10)}${cell(r.memory, 6)}${cell(r.work ?? "", 10)}${cell(r.wakeups ?? "", 9)}${over.length ? "  <" : ""}`,
  );
}
if (save) writeFileSync(save, `${JSON.stringify(results, null, 2)}\n`);
for (const p of problems) console.log(`✗ ${p}`);
process.exit(problems.length ? 1 : 0);
