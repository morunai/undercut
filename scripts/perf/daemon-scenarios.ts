#!/usr/bin/env bun
/**
 * Daemon scenarios (docs/perf/daemon.md): what daemon-perf.ts does not see. Its CPU figure is the daemon's own process;
 * here the programs it starts and its tmux server count too, and the delay other clients feel while it works.
 *
 *   bun scripts/perf/daemon-scenarios.ts [scenario …] [--bin dist/ccxd] [--json]
 *       [--threads 20] [--window-sec 30] [--transcript-mb 50] [--siblings 20]
 *       [--working 8] [--profile <dir>]   (a CPU profile of the daemon goes there; it costs CPU itself)
 *
 *   idle-claude      N claude threads at their prompt, each with a session
 *   idle-terminals   N terminal threads at a shell prompt
 *   idle-children    N child terminals, five to a claude thread
 *   idle-worktrees   N claude threads, each in a linked worktree of its own
 *   transcripts      GET transcript of a large session: cold, warm, older pages, after an append; one and two clients
 *   lineage          first messages of a new session in a project folder that holds large unrelated transcripts
 *   events           traffic at one event stream client while N threads work and their statuslines repeat unchanged
 *   mixed            --threads with a session each, --working of them (8) in a busy turn that streams its reply
 *   pty              a terminal client: until a typed key is back, and what one step of the wheel takes
 *
 * No scenario named: all of them, one after the other (about seven minutes). Every scenario has a daemon of its own,
 * fully isolated (kit.ts). macOS only.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { TranscriptPage } from "../../packages/protocol/src/index";
import { IsolatedDaemon, Programs, type Stalls, type Terminal } from "./kit";
import { SyntheticSession, sessionId, writeHistory } from "./synthetic";
import { percentile, round, type Usage, usage } from "./usage";

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    bin: { type: "string" },
    json: { type: "boolean", default: false },
    threads: { type: "string", default: "20" },
    "window-sec": { type: "string", default: "30" },
    "transcript-mb": { type: "string", default: "50" },
    working: { type: "string", default: "8" },
    profile: { type: "string" },
    siblings: { type: "string", default: "20" },
  },
});
const opts = {
  ...(args.bin ? { bin: args.bin } : {}),
  ...(args.profile ? { env: { BUN_OPTIONS: `--cpu-prof-md --cpu-prof-dir=${resolve(args.profile)}` } } : {}),
  threads: Number(args.threads),
  windowSec: Number(args["window-sec"]),
  transcriptMb: Number(args["transcript-mb"]),
  siblings: Number(args.siblings),
  busy: Number(args.working),
};

/** A table of the report; the rows are what --json prints. */
interface Table {
  title: string;
  rows: Record<string, string | number>[];
}

// --- shared steps -------------------------------------------------------------------------------------------------

/** Old sessions of other projects, as every projects tree has them. */
const OLD_TRANSCRIPTS = 2000;
/** Files of the repository: what `git status` of a worktree has to look at. */
const REPO_FILES = 500;

function seedOldTranscripts(projects: string): void {
  for (let i = 0; i < OLD_TRANSCRIPTS; i++) {
    const id = sessionId(0x10000 + i);
    const session = new SyntheticSession(id, "/w/old", i);
    writeHistory(join(projects, `-w-old-${Math.floor(i / 40)}`, `${id}.jsonl`), session, 1);
  }
}

async function createProject(d: IsolatedDaemon): Promise<string> {
  const git = (...argv: string[]) => {
    const r = Bun.spawnSync(["git", "-C", d.repo, "-c", "user.name=p", "-c", "user.email=p@p.invalid", ...argv]);
    if (r.exitCode !== 0) throw new Error(`git ${argv[0]}: ${r.stderr}`);
  };
  for (let i = 0; i < REPO_FILES; i++) {
    const dir = join(d.repo, "src", String(i % 25));
    if (i < 25) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `file-${i}.ts`), `export const value = ${i};\n`);
  }
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  const { project } = await d.api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: d.repo });
  return project.id;
}

async function createThread(d: IsolatedDaemon, projectId: string, fields: Record<string, unknown>): Promise<string> {
  const { thread } = await d.api<{ thread: { id: string } }>("POST", "/v1/threads", { projectId, ...fields });
  return thread.id;
}

interface Session {
  threadId: string;
  id: string;
  path: string;
  content: SyntheticSession;
}

/** What the SessionStart hook of a claude in `threadId` does. The transcript may not exist yet. */
async function startSession(d: IsolatedDaemon, threadId: string, n: number, folder: string): Promise<Session> {
  const id = sessionId(n);
  const path = join(d.projects, folder, `${id}.jsonl`);
  await d.hook(threadId, "SessionStart", { session_id: id, source: "startup", cwd: d.repo, transcript_path: path });
  return { threadId, id, path, content: new SyntheticSession(id, d.repo, n) };
}

const sleep = (sec: number) => Bun.sleep(sec * 1000);

interface Load {
  daemon: Usage;
  tmux: Usage;
}

/** CPU, wake-ups and writes of `seconds`, as rates. Nothing else runs in the harness meanwhile unless `work` does. */
async function measure(d: IsolatedDaemon, seconds: number): Promise<Record<string, number>> {
  const tmux = d.tmuxPid();
  const read = (): Load => ({ daemon: usage(d.pid), tmux: usage(tmux ?? d.pid) });
  const a = read();
  const at = performance.now();
  await sleep(seconds);
  const b = read();
  const sec = (performance.now() - at) / 1000;
  const pct = (from: number, to: number) => round((to - from) / sec / 10, 2);
  const daemon = pct(a.daemon.cpuMs, b.daemon.cpuMs);
  const children = pct(a.daemon.childCpuMs, b.daemon.childCpuMs);
  const server = tmux ? pct(a.tmux.cpuMs, b.tmux.cpuMs) : 0;
  return {
    "daemon CPU %": daemon,
    "children CPU %": children,
    "tmux server CPU %": server,
    "total CPU %": round(daemon + children + server, 2),
    "daemon M instructions/s": round((b.daemon.instructions - a.daemon.instructions) / sec / 1e6, 1),
    "daemon wake-ups/s": round((b.daemon.wakeups - a.daemon.wakeups) / sec, 1),
    "daemon file writes KB/s": round((b.daemon.logicalWrites - a.daemon.logicalWrites) / sec / 1024, 1),
    "daemon RSS MB": round(b.daemon.rssMb, 0),
  };
}

/** One measured value per row. */
const vertical = (values: Record<string, string | number>): Table["rows"] =>
  Object.entries(values).map(([metric, value]) => ({ metric, value }));

// --- idle ---------------------------------------------------------------------------------------------------------

type Setup = (d: IsolatedDaemon, projectId: string) => Promise<void>;

/**
 * Two windows in one daemon: CPU with nothing in the way, then launches through the counting wrappers (the probe runs
 * in the second one too, its requests would show in the first). 30 s holds one pass of every periodic job. The daemon
 * is restarted between the setup and the windows, so it finds its projects and threads at start-up as usual.
 */
async function idle(what: string, setup: Setup): Promise<Table[]> {
  const d = await IsolatedDaemon.start({ ...opts, seed: seedOldTranscripts });
  try {
    await setup(d, await createProject(d));
    await d.restart();
    await sleep(5); // start-up checks are over
    const load = await measure(d, opts.windowSec);

    d.programs.count(true);
    const from = d.programs.mark();
    const childCpu = usage(d.pid).childCpuMs;
    const { stalls } = await d.probe().during(() => sleep(opts.windowSec));
    const counted = d.programs.launches(from, d.pid);
    const countedCpu = round((usage(d.pid).childCpuMs - childCpu) / opts.windowSec / 10, 2);
    d.programs.count(false);

    const perMinute = (n: number) => round((n * 60) / opts.windowSec, 0);
    const launches = [...counted].sort((a, b) => b[1] - a[1]);
    const total = launches.reduce((sum, [, n]) => sum + n, 0);
    return [
      {
        title: `Idle, ${what}`,
        rows: vertical({
          ...load,
          "processes started per minute": perMinute(total),
          "health p99 ms": stalls.p99Ms,
          "health worst ms": stalls.worstMs,
          "children CPU % with the counting wrappers": countedCpu,
        }),
      },
      {
        title: `Idle, ${what}: processes started by the daemon`,
        rows: launches.map(([program, n]) => ({ program, "per minute": perMinute(n) })),
      },
    ];
  } finally {
    await d.stop();
  }
}

const claudeThreads =
  (count: number, fields: (i: number) => Record<string, unknown> = () => ({})): Setup =>
  async (d, projectId) => {
    for (let i = 0; i < count; i++) {
      const threadId = await createThread(d, projectId, { title: `t${i}`, ...fields(i) });
      const session = await startSession(d, threadId, i + 1, "-w-repo");
      mkdirSync(join(d.projects, "-w-repo"), { recursive: true });
      writeFileSync(session.path, session.content.lines(20));
    }
  };

const childTerminals: Setup = async (d, projectId) => {
  await claudeThreads(Math.ceil(opts.threads / 5))(d, projectId);
  const { threads } = await d.api<{ threads: { id: string }[] }>("GET", "/v1/state");
  for (let i = 0; i < opts.threads; i++) {
    await d.api("POST", `/v1/threads/${threads[i % threads.length]?.id}/terminals`, {});
  }
};

const terminalThreads: Setup = async (d, projectId) => {
  for (let i = 0; i < opts.threads; i++) await createThread(d, projectId, { kind: "terminal" });
};

// --- transcripts --------------------------------------------------------------------------------------------------

/** Until the daemon has used next to no CPU for a second. */
async function settled(d: IsolatedDaemon): Promise<void> {
  let last = performance.now();
  let cpu = usage(d.pid).cpuMs;
  while (performance.now() - last < 1000) {
    await Bun.sleep(100);
    const now = usage(d.pid).cpuMs;
    if (now - cpu > 10) last = performance.now();
    cpu = now;
  }
}

async function transcripts(): Promise<Table[]> {
  const bytes = opts.transcriptMb * 1e6;
  const history = new Map<number, SyntheticSession>();
  const d = await IsolatedDaemon.start({
    ...opts,
    seed: (projects) => {
      for (const n of [1, 2]) {
        const session = new SyntheticSession(sessionId(n), "/w/repo", n);
        writeHistory(join(projects, "-w-repo", `${session.sessionId}.jsonl`), session, bytes);
        history.set(n, session);
      }
    },
  });
  try {
    const projectId = await createProject(d);
    const open = async (n: number): Promise<Session> => {
      const s = await startSession(d, await createThread(d, projectId, { title: `t${n}` }), n, "-w-repo");
      return { ...s, content: history.get(n) as SyntheticSession };
    };
    // One session per number of clients, so that each is opened cold once.
    const one = { session: await open(1), clients: 1 };
    const two = { session: await open(2), clients: 2 };
    const appended = new Map<string, () => void>();
    const stream = await d.events((e, text) => {
      if (e.type !== "transcript.appended") return;
      for (const [uuid, seen] of appended) if (text.includes(uuid)) seen();
    });
    await sleep(3);

    const probe = d.probe();
    const rows: Table["rows"] = [];
    let peakRssMb = 0;
    const row = (request: string, clients: number, times: number[], size: number, cpuMs: number, stalls: Stalls) => {
      peakRssMb = Math.max(peakRssMb, stalls.peakRssMb);
      rows.push({
        request,
        clients,
        requests: times.length,
        "p50 ms": round(percentile(times, 50)),
        "max ms": round(Math.max(...times)),
        "answer KB": round(size / 1024, 0),
        "health worst ms": stalls.worstMs,
        "health p99 ms": stalls.p99Ms,
        "daemon CPU ms": round(cpuMs, 0),
      });
    };
    /** One GET: time until the last byte. The page is read afterwards, outside of it. */
    const get = async (s: Session, cursor?: string) => {
      const at = performance.now();
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const res = await d.fetch("GET", `/v1/threads/${s.threadId}/transcript${query}`);
      const text = await res.text();
      const ms = performance.now() - at;
      if (!res.ok) throw new Error(`transcript: ${res.status} ${text}`);
      const page = JSON.parse(text) as TranscriptPage;
      if (page.messages.length === 0) throw new Error("the daemon answered an empty transcript page");
      return { ms, size: Buffer.byteLength(text), page };
    };
    type Answer = Awaited<ReturnType<typeof get>>;
    /** Rows of one kind of request; `work` hands every answer to `record`. */
    const step = async (name: string, clients: number, work: (record: (a: Answer) => void) => Promise<unknown>) => {
      const answers: Answer[] = [];
      const cpu = usage(d.pid).cpuMs;
      const { stalls } = await probe.during(() => work((a) => answers.push(a)));
      const sizes = answers.map((a) => a.size);
      const times = answers.map((a) => a.ms);
      row(name, clients, times, percentile(sizes, 50), usage(d.pid).cpuMs - cpu, stalls);
    };

    for (const { session, clients } of [one, two]) {
      const each = (run: () => Promise<void>) => Promise.all(Array.from({ length: clients }, run));
      await step("cold", clients, (record) => each(async () => record(await get(session))));
      await step("warm", clients, (record) =>
        each(async () => {
          for (let i = 0; i < 10; i++) record(await get(session));
        }),
      );
      const newest = (await get(session)).page.nextCursor;
      await step("ten older pages", clients, (record) =>
        each(async () => {
          let cursor = newest;
          for (let i = 0; i < 10 && cursor; i++) {
            const answer = await get(session, cursor);
            record(answer);
            cursor = answer.page.nextCursor;
          }
        }),
      );
    }

    // The first append of a session also starts lineage detection (its own scenario): over before the next ones.
    for (const { session } of [one, two]) appendFileSync(session.path, session.content.lines(2));
    await sleep(1);
    await settled(d);
    for (const { session, clients } of [one, two]) {
      for (const [name, waitForEvent] of [
        ["right after an append", false],
        ["when its event arrives", true],
      ] as const) {
        await step(name, clients, async (record) => {
          for (let i = 0; i < 5; i++) {
            const lines = session.content.lines(2);
            const uuid = session.content.lastUuid as string;
            const event = new Promise<void>((ok) => appended.set(uuid, ok));
            appendFileSync(session.path, lines);
            if (waitForEvent) await event;
            const answers = await Promise.all(Array.from({ length: clients }, () => get(session)));
            for (const a of answers) {
              if (!a.page.messages.some((m) => m.uuid === uuid)) throw new Error("a page without the appended message");
              record(a);
            }
            await event;
            appended.delete(uuid);
            await sleep(0.1);
          }
        });
      }
    }
    stream.close();
    return [
      { title: `GET transcript, ${opts.transcriptMb} MB session, pages of 200 messages`, rows },
      {
        title: "Memory of the daemon during these requests",
        rows: vertical({ "peak RSS MB": peakRssMb, "RSS MB ten seconds later": await rssLater(d, 10) }),
      },
    ];
  } finally {
    await d.stop();
  }
}

async function rssLater(d: IsolatedDaemon, sec: number): Promise<number> {
  await sleep(sec);
  return round(usage(d.pid).rssMb, 0);
}

// --- lineage ------------------------------------------------------------------------------------------------------

/**
 * The first messages of a new session make the daemon look for the session it was forked from. A session that says
 * nothing about its origin (every fresh one) is compared with the others of its project folder.
 */
async function lineage(): Promise<Table[]> {
  const d = await IsolatedDaemon.start({
    ...opts,
    seed: (projects) => {
      for (let i = 0; i < opts.siblings; i++) {
        const session = new SyntheticSession(sessionId(100 + i), "/w/large", 100 + i);
        writeHistory(join(projects, "-w-large", `${session.sessionId}.jsonl`), session, opts.transcriptMb * 1e6);
      }
      mkdirSync(join(projects, "-w-empty"), { recursive: true });
    },
  });
  try {
    const projectId = await createProject(d);
    let seen: (() => void) | undefined;
    const stream = await d.events((e) => {
      if (e.type === "transcript.appended") seen?.();
    });
    const probe = d.probe();
    const rows: Table["rows"] = [];
    let n = 0;
    for (const [folder, name] of [
      ["-w-empty", "no other transcript"],
      ["-w-large", `${opts.siblings} of ${opts.transcriptMb} MB`],
      ["-w-large", `${opts.siblings} of ${opts.transcriptMb} MB, second session`],
      ["-w-large", `${opts.siblings} of ${opts.transcriptMb} MB, third session`],
    ] as const) {
      const threadId = await createThread(d, projectId, { title: `t${++n}` });
      const session = await startSession(d, threadId, n, folder);
      await sleep(2);
      await settled(d);
      const cpu = usage(d.pid);
      const { value: eventMs, stalls } = await probe.during(async () => {
        const event = new Promise<void>((ok) => {
          seen = ok;
        });
        const at = performance.now();
        writeFileSync(session.path, session.content.lines(6));
        await event;
        const ms = performance.now() - at;
        await sleep(3); // the check starts 250 ms after the batch
        await settled(d);
        return ms;
      });
      rows.push({
        "project folder holds": name,
        "event after ms": round(eventMs, 0),
        "health worst ms": stalls.worstMs,
        "health p99 ms": stalls.p99Ms,
        "health blocked ms": stalls.blockedMs,
        "daemon CPU ms": round(usage(d.pid).cpuMs - cpu.cpuMs, 0),
        "peak RSS MB": stalls.peakRssMb,
      });
    }
    stream.close();
    return [{ title: "First messages of a new session", rows }];
  } finally {
    await d.stop();
  }
}

// --- events -------------------------------------------------------------------------------------------------------

/** A statusline sample as Claude Code sends it (fixtures/poc/statusline-stdin.json); the same one every time. */
function statusline(s: Session, cwd: string): Record<string, unknown> {
  return {
    session_id: s.id,
    transcript_path: s.path,
    cwd,
    model: { id: "claude-haiku-5-5", display_name: "Haiku 5.5" },
    workspace: { current_dir: cwd, project_dir: cwd, added_dirs: [] },
    version: "2.1.346",
    output_style: { name: "default" },
    cost: { total_cost_usd: 0.0086, total_duration_ms: 59_893, total_api_duration_ms: 4149, total_lines_added: 0 },
    context_window: {
      total_input_tokens: 55_707,
      context_window_size: 1_000_000,
      current_usage: { input_tokens: 2, cache_creation_input_tokens: 225, cache_read_input_tokens: 55_480 },
      used_percentage: 14,
    },
    prompt_cache: { warm: true, ttl: "1h", expires_at: 1_700_003_600, requests: 3, misses: 0, hit_ratio: 0.79 },
    rate_limits: {
      five_hour: { used_percentage: 79, resets_at: 1_700_010_000 },
      seven_day: { used_percentage: 10, resets_at: 1_700_300_000 },
    },
  };
}

/**
 * Every second each thread writes one transcript line, runs one tool hook (PreToolUse and PostToolUse in turn), sends
 * its unchanged statusline and moves its spinner. A busy turn, spread evenly over the second.
 */
async function events(): Promise<Table[]> {
  const d = await IsolatedDaemon.start({ ...opts, working: true, seed: seedOldTranscripts });
  try {
    const projectId = await createProject(d);
    const sessions: Session[] = [];
    mkdirSync(join(d.projects, "-w-repo"), { recursive: true });
    for (let i = 0; i < opts.threads; i++) {
      const s = await startSession(d, await createThread(d, projectId, { title: `t${i}` }), i + 1, "-w-repo");
      writeFileSync(s.path, s.content.lines(6));
      await d.hook(s.threadId, "UserPromptSubmit", { session_id: s.id, cwd: d.repo, prompt: "Fix the store tests" });
      sessions.push(s);
    }
    await sleep(3);

    const seen = new Map<string, { count: number; bytes: number }>();
    const stream = await d.events((e, text) => {
      const type = seen.get(e.type) ?? { count: 0, bytes: 0 };
      type.count++;
      type.bytes += Buffer.byteLength(text);
      seen.set(e.type, type);
    });
    let tick = 0;
    let failed: unknown;
    const timer = setInterval(() => {
      const s = sessions[tick % sessions.length] as Session;
      const pass = Math.floor(tick++ / sessions.length);
      const tool = {
        session_id: s.id,
        cwd: d.repo,
        tool_name: "Bash",
        tool_use_id: `toolu_${s.id}_${Math.floor(pass / 2)}`,
        tool_input: { command: "bun test src/store", description: "Run the store tests" },
      };
      appendFileSync(s.path, s.content.line());
      Promise.all([
        d.hook(s.threadId, "Statusline", statusline(s, d.repo)),
        d.hook(s.threadId, pass % 2 === 0 ? "PreToolUse" : "PostToolUse", tool),
      ]).catch((err) => {
        failed = err;
      });
    }, 1000 / sessions.length);

    await sleep(3);
    seen.clear();
    const at = performance.now();
    const load = await measure(d, opts.windowSec / 2);
    const sec = (performance.now() - at) / 1000;
    const types = [...structuredClone(seen)].sort((a, b) => b[1].bytes - a[1].bytes);
    const { stalls } = await d.probe().during(() => sleep(opts.windowSec / 2));
    clearInterval(timer);
    stream.close();
    if (failed) throw failed;

    const total = { count: 0, bytes: 0 };
    for (const [, t] of types) {
      total.count += t.count;
      total.bytes += t.bytes;
    }
    return [
      {
        title: `Events at one client, ${opts.threads} threads working`,
        rows: [["all", total] as const, ...types].map(([event, t]) => ({
          event,
          "per second": round(t.count / sec),
          "KB/s": round(t.bytes / sec / 1024),
          "bytes each": round(t.bytes / t.count, 0),
        })),
      },
      {
        title: `Load, ${opts.threads} threads working`,
        rows: vertical({ ...load, "health p99 ms": stalls.p99Ms, "health worst ms": stalls.worstMs }),
      },
    ];
  } finally {
    await d.stop();
  }
}

// --- mixed --------------------------------------------------------------------------------------------------------

/**
 * A working day: most threads sit at their prompt, some work. Each of those sends, every second, the hooks of a command
 * (before and after), four batches of the reply it writes, three statuslines whose tokens and cost moved, and two
 * transcript lines. Requests go straight to the daemon: what the hook processes cost is process-cost.ts.
 */
async function mixed(): Promise<Table[]> {
  const d = await IsolatedDaemon.start({ ...opts, working: true, seed: seedOldTranscripts });
  try {
    const projectId = await createProject(d);
    const sessions: Session[] = [];
    mkdirSync(join(d.projects, "-w-repo"), { recursive: true });
    for (let i = 0; i < opts.threads; i++) {
      const s = await startSession(d, await createThread(d, projectId, { title: `t${i}` }), i + 1, "-w-repo");
      writeFileSync(s.path, s.content.lines(6));
      if (i < opts.busy) {
        await d.hook(s.threadId, "UserPromptSubmit", { session_id: s.id, cwd: d.repo, prompt: "Fix the store tests" });
        sessions.push(s);
      }
    }
    await sleep(3);
    let events = 0;
    let bytes = 0;
    const stream = await d.events((_e, text) => {
      events++;
      bytes += text.length;
    });

    const STEPS = 12; // of a second
    let tick = 0;
    let failed: unknown;
    const times: number[] = [];
    const hook = (s: Session, event: string, payload: Record<string, unknown>) => {
      const at = performance.now();
      d.hook(s.threadId, event, payload).then(
        () => times.push(performance.now() - at),
        (err) => {
          failed = err;
        },
      );
    };
    const timer = setInterval(
      () => {
        const s = sessions[tick % sessions.length] as Session;
        const pass = Math.floor(tick++ / sessions.length);
        const step = pass % STEPS;
        const second = Math.floor(pass / STEPS);
        const common = { session_id: s.id, cwd: d.repo };
        const tool = {
          ...common,
          tool_name: "Bash",
          tool_use_id: `toolu_${s.id}_${second}`,
          tool_input: { command: "bun test src/store", description: "Run the store tests" },
        };
        if (step === 0) hook(s, "PreToolUse", tool);
        else if (step === 6) hook(s, "PostToolUse", { ...tool, tool_response: { stdout: "ok\n".repeat(400) } });
        else if (step === 3 || step === 9) appendFileSync(s.path, s.content.line());
        else if (step % 4 === 1) {
          const line = statusline(s, d.repo);
          line.cost = { ...(line.cost as object), total_cost_usd: pass / 1000, total_duration_ms: pass * 80 };
          hook(s, "Statusline", line);
        } else if (step % 2 === 0) {
          const index = [2, 4, 8, 10].indexOf(step);
          const delta = "The store reads its rows once and keeps them until the next write. ".repeat(3);
          hook(s, "MessageDisplay", { ...common, message_id: `m${second}`, index, delta, final: index === 3 });
        }
      },
      1000 / STEPS / sessions.length,
    );

    await sleep(3);
    events = bytes = 0;
    const at = performance.now();
    const load = await measure(d, opts.windowSec);
    const sec = (performance.now() - at) / 1000;
    const perSecond = { "events/s": round(events / sec), "event KB/s": round(bytes / sec / 1024) };
    d.programs.count(true);
    const from = d.programs.mark();
    times.length = 0;
    const { stalls } = await d.probe().during(() => sleep(opts.windowSec / 2));
    const started = [...d.programs.launches(from, d.pid).values()].reduce((a, b) => a + b, 0);
    clearInterval(timer);
    stream.close();
    if (failed) throw failed;
    return [
      {
        title: `${opts.busy} of ${opts.threads} threads working`,
        rows: vertical({
          ...load,
          ...perSecond,
          "hook answered p50 ms": round(percentile(times, 50), 2),
          "hook answered p99 ms": round(percentile(times, 99), 2),
          "processes started per minute": round((started * 60) / (opts.windowSec / 2), 0),
          "health p99 ms": stalls.p99Ms,
          "health worst ms": stalls.worstMs,
        }),
      },
    ];
  } finally {
    await d.stop();
  }
}

// --- pty ----------------------------------------------------------------------------------------------------------

interface Frame {
  ms: number;
  bytes: number;
}

/** Terminals of 200×50, their client in this process. Keys are echoed by the tty; the wheel scrolls tmux's history. */
async function pty(): Promise<Table[]> {
  const d = await IsolatedDaemon.start(opts);
  try {
    const projectId = await createProject(d);
    const rows: Table["rows"] = [];
    /** A shell that has run `command`. */
    const open = async (command: string) => {
      const threadId = await createThread(d, projectId, { kind: "terminal" });
      await sleep(1.5);
      const terminal = await d.terminal(threadId, 200, 50);
      terminal.type(`${command}\r`);
      await sleep(2.5);
      return terminal;
    };
    const run = async (
      terminal: Terminal,
      input: string,
      count: number,
      gapMs: number,
      text: (i: number) => string,
    ) => {
      const answers: Frame[][] = [];
      const cpu = usage(d.pid).cpuMs;
      for (let i = 0; i < count; i++) {
        const frames: Frame[] = [];
        answers.push(frames);
        const at = performance.now();
        terminal.onFrame = (bytes) => frames.push({ ms: performance.now() - at, bytes });
        terminal.type(text(i));
        await Bun.sleep(gapMs);
      }
      terminal.onFrame = undefined;
      const answered = answers.filter((frames) => frames.length > 0);
      const all = answered.flat();
      const last = answered.map((frames) => frames.at(-1)?.ms ?? 0);
      rows.push({
        input,
        "frames each": round(all.length / answered.length, 2),
        "bytes each": round(all.reduce((sum, f) => sum + f.bytes, 0) / answered.length, 0),
        "first frame p50 ms": round(
          percentile(
            answered.map((frames) => frames[0]?.ms ?? 0),
            50,
          ),
          2,
        ),
        "last frame p50 ms": round(percentile(last, 50), 2),
        "last frame p95 ms": round(percentile(last, 95), 2),
        "daemon CPU ms each": round((usage(d.pid).cpuMs - cpu) / count, 2),
      });
    };

    const echo = await open("stty raw -echo; cat");
    await run(echo, "a key", 150, 30, (i) => String.fromCharCode(97 + (i % 26)));
    echo.close();
    const history = await open("for i in $(seq 1 3000); do echo $i the quick brown fox $RANDOM$RANDOM$RANDOM; done");
    const wheel = (i: number) => `\x1b[<${i < 60 ? 64 : 65};10;10M`;
    await run(history, "a step of the wheel, 40 per second", 120, 25, wheel);
    await sleep(0.5);
    await run(history, "a step of the wheel, 120 per second", 120, 8, wheel);
    history.close();
    return [{ title: "One terminal", rows }];
  } finally {
    await d.stop();
  }
}

// --- report -------------------------------------------------------------------------------------------------------

const SCENARIOS: Record<string, () => Promise<Table[]>> = {
  "idle-claude": () => idle(`${opts.threads} claude threads`, claudeThreads(opts.threads)),
  "idle-terminals": () => idle(`${opts.threads} terminal threads`, terminalThreads),
  "idle-children": () => idle(`${opts.threads} child terminals`, childTerminals),
  "idle-worktrees": () =>
    idle(
      `${opts.threads} linked worktrees`,
      claudeThreads(opts.threads, (i) => ({ worktree: true, branch: `perf-${i}` })),
    ),
  transcripts,
  lineage,
  events,
  mixed,
  pty,
};

/** Aligned Markdown, so that it reads in a terminal and pastes into the document. */
function render({ title, rows }: Table): string {
  const columns = Object.keys(rows[0] ?? {});
  const width = (c: string) => Math.max(c.length, 3, ...rows.map((r) => String(r[c]).length));
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    `\n${title}\n`,
    line(columns.map((c) => c.padEnd(width(c)))),
    `|${columns.map((c) => "-".repeat(width(c) + 2)).join("|")}|`,
    ...rows.map((r) => line(columns.map((c) => String(r[c]).padEnd(width(c))))),
  ].join("\n");
}

function wrapperCost(): { cpuMs: number; wallMs: number } {
  const dir = mkdtempSync(join(tmpdir(), "ccx-wrapper-"));
  try {
    return new Programs(dir).wrapperCost();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const names = positionals.length > 0 ? positionals : Object.keys(SCENARIOS);
for (const name of names) {
  if (!SCENARIOS[name]) {
    console.error(`unknown scenario "${name}"; one of: ${Object.keys(SCENARIOS).join(", ")}`);
    process.exit(2);
  }
}
const report = {
  at: new Date().toISOString(),
  mode: opts.bin ? "binary" : "source",
  options: opts,
  // What one launch through a counting wrapper costs on top (only in the windows that count launches).
  wrapper: wrapperCost(),
  scenarios: {} as Record<string, { seconds: number; loadAverage: number; tables: Table[] }>,
};
if (!args.json) console.log(`counting wrapper: +${report.wrapper.cpuMs} ms CPU per launch`);
for (const name of names) {
  const at = performance.now();
  const tables = await (SCENARIOS[name] as () => Promise<Table[]>)();
  const seconds = round((performance.now() - at) / 1000, 0);
  // The load of the whole Mac: high means other work competed for the cores.
  report.scenarios[name] = { seconds, loadAverage: round(loadavg()[0] ?? 0), tables };
  if (!args.json) console.log(tables.map(render).join("\n"), `\n\n(${name}: ${seconds} s)`);
}
if (args.json) console.log(JSON.stringify(report, null, 2));
process.exit(0);
