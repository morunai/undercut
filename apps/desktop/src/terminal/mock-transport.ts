import type { Thread } from "@ccx/protocol";
import type { MockDaemonClient } from "@/daemon/mock";
import type { TerminalSession, TerminalSize, TerminalStatus, TerminalTransport } from "./transport";

const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}22m`;
const bold = (s: string) => `${ESC}1m${s}${ESC}22m`;
// The TUI's own colours come from the terminal palette (color.terminal.ansi.*), never from app tokens.
const red = (s: string) => `${ESC}31m${s}${ESC}39m`;
const green = (s: string) => `${ESC}32m${s}${ESC}39m`;
const yellow = (s: string) => `${ESC}33m${s}${ESC}39m`;
const magenta = (s: string) => `${ESC}35m${s}${ESC}39m`;

const PROMPT = `${dim(">")} `;

/** Pads a line to `width` visible columns, ignoring ANSI escapes. */
function box(lines: string[], width: number, paint: (s: string) => string): string[] {
  const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
  const inner = width - 2;
  const body = lines.map((l) => `${paint("│")}${l}${" ".repeat(Math.max(0, inner - visible(l)))}${paint("│")}`);
  return [paint(`╭${"─".repeat(inner)}╮`), ...body, paint(`╰${"─".repeat(inner)}╯`)];
}

function screen(t: Thread, model: string, cols: number): string {
  const width = Math.max(40, Math.min(64, cols - 2));
  if (t.awaitingTrust) {
    return [
      ...box(
        [
          ` ${bold("Do you trust the files in this folder?")}`,
          "",
          `   ${t.worktreePath}`,
          "",
          `   ${dim("Claude Code may read files in this folder.")}`,
          "",
          ` ${yellow("❯")} 1. Yes, proceed`,
          "   2. No, exit",
        ],
        width,
        yellow,
      ),
      "",
    ].join("\r\n");
  }
  const lines = [
    ...box(
      [
        ` ${magenta("✻")} ${bold("Welcome to Claude Code!")}`,
        "",
        `   ${dim("/help for help, /status for your current setup")}`,
        "",
        `   ${dim("cwd:")} ${t.worktreePath}`,
        `   ${dim("model:")} ${model}  ${dim("·")}  ${dim("tmux:")} ccx:${t.tmuxWindow}`,
      ],
      width,
      magenta,
    ),
    "",
    dim(" ※ mock PTY · set VITE_CCX_DAEMON=live for the real bridge"),
    "",
    `${PROMPT}${dim(`continue with ${t.title}`)}`,
    "",
    `${magenta("●")} Picking up where we left off on ${bold(t.title)}.`,
    `  ${dim("⎿")}  Read ${bold("SPEC.md")} ${dim("(249 lines)")}`,
    `  ${dim("⎿")}  ${green("✓")} bun test ${dim("— 48 pass, 0 fail")}`,
  ];
  if (t.status === "exited") lines.push("", red(`claude exited with code ${t.exitCode ?? 0}`), "");
  else lines.push("", PROMPT);
  return lines.join("\r\n");
}

/**
 * Stand-in for the PTY bridge: draws a fake Claude Code TUI for the selected thread and echoes input with
 * minimal line editing. Purely local; nothing is sent anywhere.
 */
export class MockTerminalTransport implements TerminalTransport {
  constructor(private readonly daemon: Pick<MockDaemonClient, "peek">) {}

  attach(threadId: string, size: TerminalSize): TerminalSession {
    const data = new Set<(b: Uint8Array) => void>();
    const status = new Set<(s: TerminalStatus) => void>();
    const encoder = new TextEncoder();
    let current = threadId;
    let line = "";
    let disposed = false;
    let cols = size.cols;
    let last: TerminalStatus = { state: "attaching" };

    const out = (s: string) => {
      if (disposed) return;
      const bytes = encoder.encode(s);
      for (const l of data) l(bytes);
    };
    const setStatus = (s: TerminalStatus) => {
      last = s;
      for (const l of status) l(s);
    };
    const draw = () => {
      const state = this.daemon.peek();
      const t = state.threads.find((x) => x.id === current);
      if (!t) return;
      const model = state.statuslines.find((s) => s.threadId === current)?.model ?? "Opus";
      // tmux repaints the whole screen on attach, select-window and resize.
      out(`${ESC}2J${ESC}3J${ESC}H${screen(t, model, cols)}${line}`);
      setStatus({ state: "ready", threadId: current });
    };

    // Deliver the first screen asynchronously, like a real attach would.
    let timer = setTimeout(draw, 0);

    return {
      onData(listener) {
        data.add(listener);
        return () => data.delete(listener);
      },
      onStatus(listener) {
        status.add(listener);
        listener(last);
        return () => status.delete(listener);
      },
      write(input) {
        // The mock ignores escape sequences (arrows, function keys, focus reports).
        const plain = input.replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|O.|.)?/g, "");
        for (const ch of plain) {
          if (ch === "\r") {
            const text = line.trim();
            line = "";
            out("\r\n");
            if (text) {
              out(
                `${magenta("●")} ${dim("(mock)")} Got it: “${text}”.\r\n  ${dim("⎿")}  ${dim("A real session would receive this through the PTY bridge.")}\r\n`,
              );
            }
            out(`\r\n${PROMPT}`);
          } else if (ch === "\x7f" || ch === "\b") {
            if (line.length > 0) {
              line = line.slice(0, -1);
              out("\b \b");
            }
          } else if (ch === "\x03") {
            line = "";
            out(`^C\r\n\r\n${PROMPT}`);
          } else if (ch >= " ") {
            line += ch;
            out(ch);
          }
        }
      },
      resize(next) {
        if (next.cols === cols) return;
        cols = next.cols;
        draw();
      },
      select(id) {
        current = id;
        line = "";
        setStatus({ state: "attaching" });
        clearTimeout(timer);
        timer = setTimeout(draw, 0);
      },
      dispose() {
        disposed = true;
        clearTimeout(timer);
        data.clear();
        status.clear();
      },
    };
  }
}
