#!/usr/bin/env bun
/**
 * Daemon performance harness (docs/perf/daemon.md). Fully isolated: temp CCX_HOME, its own port, its own tmux
 * socket, a synthetic ~/.claude/projects tree, the fake claude from apps/daemon/test/fixtures. Never the user's
 * daemon, tmux server, claude or ~/.claude.
 *
 *   bun scripts/perf/daemon-perf.ts [--bin dist/ccxd] [--threads 10] [--idle-sec 60] [--transcripts 2000]
 *                                   [--clients 1,10,50] [--events 200] [--pty-mb 32] [--json]
 *
 * Measures: idle CPU% and RSS with N threads, event fan-out latency (PATCH → thread.updated at K WebSocket
 * clients), PTY WebSocket throughput (`cat` of a large file in a terminal thread, through tmux and the bridge).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const FAKE_CLAUDE = join(ROOT, "apps/daemon/test/fixtures/fake-claude");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

const opts = {
  bin: arg("bin", ""),
  threads: Number(arg("threads", "10")),
  idleSec: Number(arg("idle-sec", "60")),
  transcripts: Number(arg("transcripts", "2000")),
  clients: arg("clients", "1,10,50").split(",").map(Number),
  events: Number(arg("events", "200")),
  ptyMb: Number(arg("pty-mb", "32")),
  json: process.argv.includes("--json"),
};

const work = mkdtempSync(join(tmpdir(), "ccx-perf-"));
const port = 47_000 + Math.floor(Math.random() * 800);
const socket = `ccx-perf-${process.pid}`;
const home = join(work, "home");
const projects = join(work, "projects");
const repo = join(work, "repo");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  CCX_HOME: home,
  CCX_PORT: String(port),
  CCX_TAILSCALE: "off",
  CCX_TMUX_SOCKET: socket,
  CCX_CLAUDE_PROJECTS_DIR: projects,
  CCX_CLAUDE_BIN: FAKE_CLAUDE,
};
delete env.TMUX;
delete env.TMUX_PANE;
const base = `http://127.0.0.1:${port}`;
let token = "";
const headers = () => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

function setupFiles(): void {
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "perf\n");
  spawnSync("git", ["-C", repo, "add", "."]);
  spawnSync("git", ["-C", repo, "-c", "user.name=p", "-c", "user.email=p@p", "commit", "-qm", "init"]);
  // A realistic idle tree: many old sessions across many project folders.
  const perDir = 40;
  for (let i = 0; i < opts.transcripts; i++) {
    const dir = join(projects, `-Users-perf-project-${Math.floor(i / perDir)}`);
    if (i % perDir === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${crypto.randomUUID()}.jsonl`), '{"type":"user","message":{"content":"hi"}}\n');
  }
}

/** [rss KiB, cpu seconds] of a pid. */
function sample(pid: number): { rssKb: number; cpuSec: number } {
  const out = spawnSync("ps", ["-o", "rss=,time=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  const [rss = "0", time = "0:0"] = out.split(/\s+/);
  const parts = time.split(":").map(Number);
  const cpuSec = parts.reduce((acc, p) => acc * 60 + p, 0);
  return { rssKb: Number(rss), cpuSec };
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};

async function main(): Promise<void> {
  setupFiles();
  const cmd = opts.bin
    ? [resolve(opts.bin), "daemon"]
    : [process.execPath, join(ROOT, "apps/daemon/src/cli/main.ts"), "daemon"];
  const child = spawn(cmd[0] as string, cmd.slice(1), { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  const pid = child.pid as number;
  const report: Record<string, unknown> = { mode: opts.bin ? "binary" : "source", port };
  try {
    for (let i = 0; i < 200; i++) {
      try {
        token = readFileSync(join(home, "token"), "utf8").trim();
        if ((await fetch(`${base}/v1/health`, { headers: headers() })).ok) break;
      } catch {}
      await Bun.sleep(50);
    }
    const startup = sample(pid);
    report.startup = { rssMb: +(startup.rssKb / 1024).toFixed(1) };

    // N claude threads (fake claude idles at its prompt).
    const { project } = await api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: repo });
    const threadIds: string[] = [];
    for (let i = 0; i < opts.threads; i++) {
      const { thread } = await api<{ thread: { id: string } }>("POST", "/v1/threads", {
        projectId: project.id,
        title: `t${i}`,
      });
      threadIds.push(thread.id);
    }
    await Bun.sleep(5000);
    const a = sample(pid);
    const t0 = performance.now();
    await Bun.sleep(opts.idleSec * 1000);
    const b = sample(pid);
    const wall = (performance.now() - t0) / 1000;
    report.idle = {
      threads: opts.threads,
      transcriptFiles: opts.transcripts,
      seconds: Math.round(wall),
      cpuPct: +((100 * (b.cpuSec - a.cpuSec)) / wall).toFixed(2),
      rssMb: +(b.rssKb / 1024).toFixed(1),
    };

    // Event fan-out latency: PATCH → thread.updated at every client.
    const fanout: Record<string, unknown>[] = [];
    for (const k of opts.clients) {
      const sockets: WebSocket[] = [];
      const seen = new Map<string, number[]>();
      await Promise.all(
        Array.from({ length: k }, () => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/events`, { headers: headers() } as never);
          sockets.push(ws);
          ws.onmessage = (ev) => {
            const t = performance.now();
            const e = JSON.parse(String(ev.data)) as { type: string; payload: { thread?: { statusNote?: string } } };
            const note = e.type === "thread.updated" ? e.payload.thread?.statusNote : undefined;
            if (note?.startsWith("perf-")) {
              const list = seen.get(note) ?? [];
              list.push(t);
              seen.set(note, list);
            }
          };
          return new Promise<void>((ok) => {
            ws.onopen = () => ok();
          });
        }),
      );
      await Bun.sleep(300);
      const sent = new Map<string, number>();
      const id = threadIds[0] as string;
      for (let i = 0; i < opts.events; i++) {
        const note = `perf-${k}-${i}`;
        sent.set(note, performance.now());
        await api("PATCH", `/v1/threads/${id}`, { statusNote: note });
      }
      await Bun.sleep(500);
      const lat: number[] = [];
      let missing = 0;
      for (const [note, at] of sent) {
        const got = seen.get(note) ?? [];
        missing += k - got.length;
        for (const t of got) lat.push(t - at);
      }
      fanout.push({
        clients: k,
        events: opts.events,
        p50ms: +pct(lat, 50).toFixed(2),
        p95ms: +pct(lat, 95).toFixed(2),
        maxMs: +Math.max(...lat).toFixed(2),
        missing,
      });
      for (const ws of sockets) ws.close();
      await Bun.sleep(200);
    }
    report.fanout = fanout;

    // PTY throughput: cat a big file in a terminal thread through tmux + the WS bridge.
    const big = join(work, "big.txt");
    const line = `${"0123456789abcdef".repeat(6)}\n`;
    writeFileSync(big, line.repeat(Math.ceil((opts.ptyMb * 1024 * 1024) / line.length)));
    const { thread: term } = await api<{ thread: { id: string } }>("POST", "/v1/threads", {
      projectId: project.id,
      title: "term",
      kind: "terminal",
    });
    await Bun.sleep(1500);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/threads/${term.id}/pty?cols=200&rows=50`, {
      headers: headers(),
    } as never);
    ws.binaryType = "arraybuffer";
    let bytes = 0;
    let ready = false;
    let doneAt = 0;
    let closed = "";
    const rssBefore = sample(pid).rssKb;
    let rssPeak = rssBefore;
    const tail: string[] = [];
    const decoder = new TextDecoder();
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        if (ev.data.includes('"ready"')) ready = true;
        return;
      }
      const chunk = new Uint8Array(ev.data as ArrayBuffer);
      bytes += chunk.byteLength;
      tail.push(decoder.decode(chunk));
      if (tail.length > 4) tail.shift();
      if (!doneAt && tail.join("").includes("__PERF_DONE__")) doneAt = performance.now();
    };
    ws.onclose = (ev) => {
      closed = `${ev.code} ${ev.reason}`;
    };
    while (!ready && !closed) await Bun.sleep(20);
    await Bun.sleep(500);
    bytes = 0;
    const start = performance.now();
    ws.send(new TextEncoder().encode(`cat ${big}; echo __PERF_""DONE__\r`));
    const deadline = start + 120_000;
    while (!doneAt && !closed && performance.now() < deadline) {
      await Bun.sleep(50);
      rssPeak = Math.max(rssPeak, sample(pid).rssKb);
    }
    const secs = ((doneAt || performance.now()) - start) / 1000;
    report.pty = {
      fileMb: opts.ptyMb,
      seconds: +secs.toFixed(2),
      fileMbPerSec: +(opts.ptyMb / secs).toFixed(1),
      wsBytesMb: +(bytes / 1024 / 1024).toFixed(1),
      wsMbPerSec: +(bytes / 1024 / 1024 / secs).toFixed(1),
      daemonRssGrowthMb: +((rssPeak - rssBefore) / 1024).toFixed(1),
      completed: doneAt > 0,
      ...(closed ? { closed } : {}),
    };
    ws.close();
    report.final = { rssMb: +(sample(pid).rssKb / 1024).toFixed(1) };
  } finally {
    child.kill("SIGTERM");
    await new Promise((ok) => child.once("exit", ok));
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    rmSync(work, { recursive: true, force: true });
  }
  if (opts.json) console.log(JSON.stringify(report));
  else console.log(JSON.stringify(report, null, 2));
  if (stderr.includes("failed"))
    console.error(
      stderr
        .split("\n")
        .filter((l) => l.includes("failed"))
        .slice(0, 5)
        .join("\n"),
    );
}

await main();
