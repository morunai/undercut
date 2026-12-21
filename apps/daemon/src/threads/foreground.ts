/**
 * Who owns a pane's terminal right now. A `terminal` thread's pane runs the user's shell; ccx may type a prompt
 * there only while *the thread's* claude is the foreground job, else the text would run as a shell command (or go
 * to another program). Neither the persisted `claudeRunning` flag (a crashed claude sends no SessionEnd) nor the
 * screen (a shell prompt can look like claude's `❯`) proves that, so the processes on the pane's terminal are
 * inspected: the pane's own process (the shell), the terminal's foreground process group, and every process on
 * that terminal (a suspended claude is still there, just not in the foreground).
 *
 * Cheap by construction: the pane's process, then only the processes on its terminal, never the whole process table.
 * Read from the kernel (system/processes.ts); where that is unavailable, two `ps` calls (`-p`, `-t`).
 */
import { basename } from "node:path";
import { type ProcessReader, type ProcessTable, processReader, TICK_MS } from "../system/processes";

const INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "node", "bun", "deno"]);
/** Names a login/interactive shell runs under (ucomm), with or without the login `-`. */
const SHELLS = new Set([
  "zsh",
  "bash",
  "sh",
  "dash",
  "ksh",
  "mksh",
  "oksh",
  "tcsh",
  "csh",
  "fish",
  "nu",
  "yash",
  "ash",
]);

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

/** A shell's process name (`zsh`, `-zsh`, `/bin/bash`). */
export function isShellName(comm: string): boolean {
  return SHELLS.has(basename(comm.replace(/^-/, "")));
}

export interface PaneProcess {
  pid: number;
  pgid: number;
  comm: string;
  args: string;
}

/** The processes of one pane's terminal, as seen at one moment. */
export interface PaneSnapshot {
  /** The pane's own process (a terminal tab's shell): its process group, and the terminal's foreground group. */
  leader: { pid: number; pgid: number; tpgid: number; comm: string };
  /** Every process on the pane's terminal (including the leader). */
  processes: PaneProcess[];
}

/** Inspect the terminal whose session leader is `panePid`; undefined when it cannot be inspected (never a guess). */
export type PaneInspector = (panePid: number) => Promise<PaneSnapshot | undefined>;

/** Claude processes in the terminal's foreground process group. */
export function foregroundClaudes(snap: PaneSnapshot): number[] {
  return snap.processes
    .filter((p) => p.pgid === snap.leader.tpgid && isClaudeCommand(p.comm, p.args))
    .map((p) => p.pid);
}

/** Every claude process on the terminal, foreground or not (a suspended one counts: it is still alive). */
export function terminalClaudes(snap: PaneSnapshot): number[] {
  return snap.processes.filter((p) => isClaudeCommand(p.comm, p.args)).map((p) => p.pid);
}

/**
 * The shell itself sits at its prompt: the pane's process is still a shell (not something it `exec`ed into,
 * e.g. `exec vim`), its own process group is the terminal's foreground group, and no claude shares that group (a
 * shell without job control runs its commands in its own group, e.g. ccx's `/bin/sh` resume wrapper). Prompt
 * helpers a shell keeps in its own group (async plugins) do not make it busy.
 */
export function shellIdle(snap: PaneSnapshot): boolean {
  const l = snap.leader;
  if (!(l.tpgid > 0 && l.tpgid === l.pgid && isShellName(l.comm))) return false;
  return !snap.processes.some((p) => p.pgid === l.tpgid && p.pid !== l.pid && isClaudeCommand(p.comm, p.args));
}

/**
 * The claude of this pane a prompt may go to: one in the foreground group that is `expected` (the pids hooks
 * reported for the thread's active session) when that is known; else the only foreground claude. Anything
 * ambiguous (none, several, not the expected process) → undefined: nothing is typed.
 */
export function boundClaude(snap: PaneSnapshot, expected: readonly number[] | undefined): number | undefined {
  const fg = foregroundClaudes(snap);
  if (expected && expected.length > 0) return fg.find((pid) => expected.includes(pid));
  return fg.length === 1 ? fg[0] : undefined;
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

/** Parse `ps -o pid=,pgid=,tpgid=,tty=,ucomm= -p <pid>` (one line). */
export function parseLeader(
  out: string,
): { pid: number; pgid: number; tpgid: number; tty: string; comm: string } | undefined {
  const m = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/m.exec(out);
  if (!m) return undefined;
  return {
    pid: Number(m[1]),
    pgid: Number(m[2]),
    tpgid: Number(m[3]),
    tty: m[4] as string,
    comm: m[5] as string,
  };
}

/** Parse `ps -o pid=,pgid=,ucomm=,args= -t <tty>`. */
export function parseTerminalProcesses(out: string): PaneProcess[] {
  const list: PaneProcess[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (m) list.push({ pid: Number(m[1]), pgid: Number(m[2]), comm: m[3] as string, args: (m[4] as string).trim() });
  }
  return list;
}

/** The leader and the processes on its terminal, as they are now. */
export const systemPaneInspector: PaneInspector = async (panePid) => {
  const reader = processReader();
  return reader ? inspectPane(reader, reader.table(), panePid) : psPaneInspector(panePid);
};

/**
 * For the periodic jobs that title a tab after its foreground job (jobTitle): one process table serves every pane of a
 * tick, and `processes` holds the foreground group only (nothing while the shell is at its prompt).
 */
export const foregroundInspector: PaneInspector = async (panePid) => {
  const reader = processReader();
  return reader ? inspectPane(reader, reader.table(TICK_MS), panePid, true) : psPaneInspector(panePid);
};

async function inspectPane(
  reader: ProcessReader,
  table: ProcessTable,
  panePid: number,
  foregroundOnly = false,
): Promise<PaneSnapshot | undefined> {
  const leader = table.get(panePid);
  if (leader?.terminal === undefined) return undefined;
  const processes: PaneProcess[] = [];
  const atPrompt = leader.tpgid === leader.pgid;
  for (const p of foregroundOnly && atPrompt ? [] : table.onTerminal(leader.terminal)) {
    if (foregroundOnly && p.pgid !== leader.tpgid) continue;
    const args = reader.args(p.pid);
    // Another user's (`sudo …`, `top`), or gone since: only `ps`, which is setuid root, can say what it runs.
    if (args === undefined) return psPaneInspector(panePid);
    processes.push({ pid: p.pid, pgid: p.pgid, comm: p.comm, args });
  }
  return { leader: { pid: leader.pid, pgid: leader.pgid, tpgid: leader.tpgid, comm: leader.comm }, processes };
}

/** The same through `ps`. */
export const psPaneInspector: PaneInspector = async (panePid) => {
  if (!Number.isInteger(panePid) || panePid <= 0) return undefined;
  const leader = parseLeader((await run(["ps", "-o", "pid=,pgid=,tpgid=,tty=,ucomm=", "-p", String(panePid)])) ?? "");
  if (!leader || leader.pid !== panePid || leader.tty === "??" || leader.tty === "-" || !/^[\w/]+$/.test(leader.tty)) {
    return undefined;
  }
  const out = await run(["ps", "-o", "pid=,pgid=,ucomm=,args=", "-t", leader.tty]);
  if (out === undefined) return undefined;
  const processes = parseTerminalProcesses(out);
  if (!processes.some((p) => p.pid === panePid)) return undefined; // the terminal changed under us
  return { leader: { pid: leader.pid, pgid: leader.pgid, tpgid: leader.tpgid, comm: leader.comm }, processes };
};
