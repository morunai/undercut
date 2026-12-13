import type { TerminalSession, TerminalSize, TerminalTransport } from "./transport";

export interface MockThreadInfo {
  title: string;
  cwd: string;
  model: string;
}

const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}22m`;
const bold = (s: string) => `${ESC}1m${s}${ESC}22m`;
const accent = (s: string) => `${ESC}38;5;209m${s}${ESC}39m`;
const green = (s: string) => `${ESC}32m${s}${ESC}39m`;

const PROMPT = `${dim(">")} `;

/** Pads a line to `width` visible columns, ignoring ANSI escapes. */
function box(lines: string[], width: number): string[] {
  const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
  const inner = width - 2;
  const top = accent(`╭${"─".repeat(inner)}╮`);
  const bottom = accent(`╰${"─".repeat(inner)}╯`);
  const body = lines.map((l) => `${accent("│")}${l}${" ".repeat(Math.max(0, inner - visible(l)))}${accent("│")}`);
  return [top, ...body, bottom];
}

/**
 * Stand-in for the PTY bridge: prints a fake Claude Code TUI banner and echoes input with
 * minimal line editing. Purely local; nothing is sent anywhere.
 */
export class MockTerminalTransport implements TerminalTransport {
  constructor(private readonly info: (threadId: string) => MockThreadInfo | undefined) {}

  attach(threadId: string, size: TerminalSize): TerminalSession {
    const listeners = new Set<(b: Uint8Array) => void>();
    const encoder = new TextEncoder();
    let line = "";
    let disposed = false;
    let cols = size.cols;

    const out = (s: string) => {
      if (disposed) return;
      const bytes = encoder.encode(s);
      for (const l of listeners) l(bytes);
    };

    const info = this.info(threadId) ?? { title: threadId, cwd: "~", model: "Opus" };
    const banner = () => {
      const width = Math.max(40, Math.min(64, cols - 2));
      const lines = box(
        [
          ` ${accent("✻")} ${bold("Welcome to Claude Code!")}`,
          "",
          `   ${dim("/help for help, /status for your current setup")}`,
          "",
          `   ${dim("cwd:")} ${info.cwd}`,
          `   ${dim("model:")} ${info.model}  ${dim("·")}  ${dim("tmux:")} ccx:${threadId}`,
        ],
        width,
      );
      return [
        ...lines,
        "",
        dim(" ※ mock transport · TODO(M0): tmux attach"),
        "",
        `${PROMPT}${dim(`continue with ${info.title}`)}`,
        "",
        `${accent("●")} Picking up where we left off on ${bold(info.title)}.`,
        `  ${dim("⎿")}  Read ${bold("SPEC.md")} ${dim("(249 lines)")}`,
        `  ${dim("⎿")}  ${green("✓")} bun test ${dim("— 48 pass, 0 fail")}`,
        "",
        PROMPT,
      ].join("\r\n");
    };

    // Deliver the banner asynchronously, like a real attach would.
    const t = setTimeout(() => out(banner()), 0);

    return {
      onData(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      write(data) {
        // The mock ignores escape sequences (arrows, function keys, focus reports).
        const plain = data.replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|O.|.)?/g, "");
        for (const ch of plain) {
          if (ch === "\r") {
            const text = line.trim();
            line = "";
            out("\r\n");
            if (text) {
              out(`${accent("●")} ${dim("(mock)")} Got it: “${text}”.\r\n  ${dim("⎿")}  ${dim("A real session would receive this via tmux.")}\r\n`);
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
        // tmux repaints the whole screen on resize; mimic that instead of letting xterm reflow the box.
        out(`${ESC}2J${ESC}3J${ESC}H${banner()}${line}`);
      },
      dispose() {
        disposed = true;
        clearTimeout(t);
        listeners.clear();
      },
    };
  }
}
