/**
 * Who owns a pane's terminal right now. A `terminal` thread's pane runs the user's shell; ccx may type a prompt
 * there only while claude is the foreground job, else the text would run as a shell command. Neither the
 * persisted `claudeRunning` flag (a crashed claude sends no SessionEnd) nor the screen (a shell prompt can look
 * like claude's `❯`) proves that, so the foreground process group of the pane's tty is checked: one of its
 * processes must be the claude CLI.
 */
import { basename } from "node:path";

/** true when the foreground job of the terminal whose session leader is `panePid` is claude. */
export type ForegroundProbe = (panePid: number) => Promise<boolean>;

const INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "node", "bun", "deno"]);

/** argv[0] (or the script an interpreter runs, argv[1]) names the claude CLI. */
export function isClaudeCommand(comm: string, args: string): boolean {
  const name = basename(comm);
  // A running claude reports its version as its process name (D28), else `claude`.
  if (name === "claude" || /^\d+\.\d+\.\d+$/.test(name)) return true;
  const [first = "", second = ""] = args.trim().split(/\s+/);
  const isClaude = (word: string) =>
    ["claude", "fake-claude"].includes(basename(word)) || /@anthropic-ai\/claude-code\/cli\.m?js$/.test(word);
  if (isClaude(first)) return true;
  // An interpreter running claude (npm install: `node …/cli.js`; tests: `/bin/sh …/fake-claude`).
  return INTERPRETERS.has(basename(first)) && isClaude(second);
}

async function run(argv: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** ps-based probe (macOS/Linux). Unknown → false (refuse rather than type into a shell). */
export const systemForegroundProbe: ForegroundProbe = async (panePid) => {
  if (!Number.isInteger(panePid) || panePid <= 0) return false;
  const tpgid = Number((await run(["ps", "-o", "tpgid=", "-p", String(panePid)]))?.trim());
  if (!Number.isInteger(tpgid) || tpgid <= 0) return false;
  // ucomm: the process name without its path (claude's is its version, D28); args: the command line.
  const list = await run(["ps", "-A", "-o", "pgid=,ucomm=,args="]);
  if (!list) return false;
  for (const line of list.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m || Number(m[1]) !== tpgid) continue;
    if (isClaudeCommand(m[2] as string, m[3] as string)) return true;
  }
  return false;
};

/** true when the shell (the pane's own process) is the foreground job: nothing runs in it right now. */
export const systemShellIdleProbe: ForegroundProbe = async (panePid) => {
  if (!Number.isInteger(panePid) || panePid <= 0) return false;
  const m = /^\s*(-?\d+)\s+(\d+)\s*$/.exec((await run(["ps", "-o", "tpgid=,pgid=", "-p", String(panePid)])) ?? "");
  return m !== null && Number(m[1]) > 0 && Number(m[1]) === Number(m[2]);
};
