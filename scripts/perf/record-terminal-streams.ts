#!/usr/bin/env bun
/**
 * Records what tmux sends a 140x46 terminal client, for the Mac app's terminal benchmark
 * (apps/macos/CcxMacTests/TerminalPerfTests.swift):
 *
 *   bun scripts/perf/record-terminal-streams.ts
 *
 * An own tmux server (`-L ccx-rec-<pid>`, `-f /dev/null`, the options of tmux/server.ts) runs a synthetic full-screen
 * program (this file with `--program`) that behaves like Claude Code. It draws one step per byte it reads, so a step is
 * one frame of the recording: everything tmux sent until it went quiet. Files: raw deflate of [u32 LE length, bytes]….
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COLS = 140;
const ROWS = 46;
const OUT = join(import.meta.dir, "../../apps/macos/CcxMacTests/TerminalStreams");
const STEPS = { status: 90, scroll: 45, typing: 90, flood: 1 } as const;
type Scenario = keyof typeof STEPS;

const E = "\x1b";
const at = (row: number, col = 1) => `${E}[${row};${col}H`;

/** Styled text as an agent's screen has it: headings, code, diffs, paths, accents, wide and joined characters. */
function styledLine(n: number): string {
  const dim = (s: string) => `${E}[2m${s}${E}[22m`;
  const fg = (c: number, s: string) => `${E}[38;5;${c}m${s}${E}[39m`;
  const rgb = (c: string, s: string) => `${E}[38;2;${c}m${s}${E}[39m`;
  switch (n % 9) {
    case 0:
      return `${E}[1m⏺ Update(src/module-${n}.ts)${E}[22m ${dim(`added ${n % 40} lines, removed ${n % 7}`)}`;
    case 1:
      return `${E}[48;2;34;64;41m ${String(n).padStart(5)} +  const value${n} = ${rgb("140;200;255", `"text ${n}"`)}; ${fg(114, `// keeps the order of ${n}`)}${E}[K${E}[49m`;
    case 2:
      return `${E}[48;2;74;34;41m ${String(n).padStart(5)} -  const value${n} = compute(${rgb("255;180;120", String(n * 37))}, options);${E}[K${E}[49m`;
    case 3:
      return `  The reader keeps ${E}[3mone${E}[23m buffer per ${E}[1mconnection${E}[22m, so entry ${n} is parsed once and drawn as it arrives.`;
    case 4:
      return `  ⎿  ${fg(173, `docs/part-${n}/notes.md`)}:${n} ${dim("·")} ${E}[4mhttps://example.com/${n}${E}[24m`;
    case 5:
      return `  Tiếng Việt có dấu: Ế Ễ Ộ ữ, dòng ${n}; 漢字 ${n}, ✓ done, → next`;
    case 6:
      return dim(`  ${"─".repeat(60)} ${n}`);
    case 7:
      return `  ${fg(203, "error")} ${n}: expected ${fg(220, "';'")} at ${n % 80}:${n % 13}, ${E}[7m found ${E}[27m ${fg(81, "identifier")}`;
    default:
      return "";
  }
}

function program(scenario: Scenario): void {
  const out = (s: string) => process.stdout.write(s);
  const spinner = ["✻", "✽", "✶", "✳", "✢", "·"];
  const box = (typed: string) =>
    `${at(ROWS - 3)}${E}[38;5;244m${"─".repeat(COLS)}${E}[39m${at(ROWS - 2)}❯ ${typed}${E}[K${at(ROWS - 1)}${E}[38;5;244m${"─".repeat(COLS)}${E}[39m`;
  const status = (i: number) =>
    `${at(1)}${E}[38;5;174m${spinner[i % spinner.length]} Working…${E}[39m ${E}[2m(${Math.floor(i / 8)}s · ↓ ${(i * 0.1).toFixed(1)}k tokens)${E}[22m${E}[K`;
  const page = (from: number) => {
    let s = "";
    for (let r = 2; r < ROWS - 3; r++) s += `${at(r)}${styledLine(from + r)}${E}[K`;
    return s;
  };
  const words = "please check why the second pass draws every row again and keep tiếng Việt right ";
  process.stdin.setRawMode(true);
  out(`${E}[?1049h${E}[2J${status(0)}${page(0)}${box("")}${at(ROWS - 2, 3)}`);
  let i = 0;
  process.stdin.on("data", (d) => {
    for (const byte of d) {
      if (byte === 0x71) process.exit(0);
      if (byte !== 0x2e) continue; // tmux's own replies and focus reports are no steps
      i += 1;
      const typed = [...words].slice(0, i % words.length).join("");
      const caret = at(ROWS - 2, 3 + [...typed].length);
      if (scenario === "status") out(`${E}[?25l${status(i)}${box(typed)}${caret}${E}[?25h`);
      else if (scenario === "typing") out(`${[...words][(i - 1) % words.length]}`);
      else if (scenario === "scroll") out(`${E}[?25l${page(i)}${caret}${E}[?25h`);
      else {
        out(`${E}[?1049l`);
        for (let n = 0; n < 40000; n++) out(`${styledLine(n)}\r\n`);
      }
    }
  });
}

async function record(scenario: Scenario, dir: string): Promise<void> {
  const socket = `ccx-rec-${process.pid}`;
  const env = { PATH: process.env.PATH ?? "", HOME: dir, LANG: "en_US.UTF-8", TERM: "xterm-256color" };
  const tmux = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-L", socket, "-f", "/dev/null", ...args], { env, cwd: dir });
  const frames: Uint8Array[] = [];
  let parts: Uint8Array[] = [];
  let last = 0;
  const quiet = async (ms: number) => {
    const start = performance.now();
    last = start;
    while (performance.now() - last < ms && performance.now() - start < 5000) await Bun.sleep(2);
  };
  const cut = () => {
    if (parts.length > 0) frames.push(Buffer.concat(parts));
    parts = [];
  };
  try {
    tmux(
      ...["new-session", "-d", "-x", String(COLS), "-y", String(ROWS), "-s", "rec"],
      `exec '${process.execPath}' '${import.meta.path}' --program ${scenario}`,
      ...[";", "set-option", "-g", "status", "off", ";", "set-option", "-g", "mouse", "on"],
      ...[";", "set-option", "-s", "escape-time", "10", ";", "set-option", "-s", "focus-events", "on"],
      ...[";", "set-option", "-s", "terminal-features[90]", "xterm-256color:RGB:usstyle:hyperlinks"],
    );
    await Bun.sleep(700);
    const client = Bun.spawn(["tmux", "-L", socket, "attach-session", "-t", "rec"], {
      env,
      cwd: dir,
      terminal: {
        cols: COLS,
        rows: ROWS,
        name: "xterm-256color",
        data: (_t: unknown, chunk: Uint8Array) => {
          parts.push(new Uint8Array(chunk));
          last = performance.now();
        },
      },
    } as Parameters<typeof Bun.spawn>[1]) as unknown as { terminal: { write(s: string): void } };
    await quiet(300);
    cut();
    if (scenario === "flood") {
      // A flood has no steps: a frame is what arrived during one 60 Hz refresh.
      const timer = setInterval(cut, 16);
      client.terminal.write(".");
      await quiet(400);
      clearInterval(timer);
      cut();
    } else {
      for (let i = 0; i < STEPS[scenario]; i++) {
        client.terminal.write(".");
        await quiet(25);
        cut();
      }
    }
  } finally {
    tmux("kill-server");
  }
  const size = Buffer.concat(
    frames.flatMap((f) => {
      const n = Buffer.alloc(4);
      n.writeUInt32LE(f.length);
      return [n, Buffer.from(f)];
    }),
  );
  writeFileSync(join(OUT, `${scenario}.stream`), Bun.deflateSync(size, { level: 9 }));
  console.log(`${scenario}: ${frames.length} frames, ${size.length} bytes`);
}

const arg = process.argv.indexOf("--program");
if (arg > 0) program(process.argv[arg + 1] as Scenario);
else {
  const dir = mkdtempSync(join(tmpdir(), "ccx-rec-"));
  for (const scenario of Object.keys(STEPS) as Scenario[]) await record(scenario, dir);
  rmSync(dir, { recursive: true });
}
