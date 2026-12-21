/**
 * Listening TCP ports of the processes in a tmux pane (child terminals and thread panes): the process tree, then the
 * sockets of the panes' descendants only, read from the kernel (system/processes.ts). Where that is unavailable: one
 * `ps` and one `lsof` per pass.
 *
 * Claude Code's own listeners (its IDE / MCP bridge on a loopback port, MCP servers it spawns) are not the user's: a
 * claude process (recognised by its binary: `claude`, its version as the process name, or `node …/cli.js`) and
 * everything below it are left out, so only the user's processes count (a shell's jobs, a dev server).
 */
import { processReader } from "../system/processes";
import { isClaudeCommand } from "../threads/foreground";

export interface ProcessCommand {
  /** Process name (`ucomm`: `zsh`, `node`, `2.1.346` for a native claude). */
  comm: string;
  /** Full command line. */
  args: string;
}

export interface ProcessTree {
  /** ppid → child pids. */
  children: Map<number, number[]>;
  /** pid → name and command line (absent when they cannot be read). */
  commands: Pick<ReadonlyMap<number, ProcessCommand>, "get">;
}

/** Every process's parent, name and command line; undefined when they cannot be read. */
export type ProcessTreeProbe = () => Promise<ProcessTree | undefined>;

/** pid → TCP ports it listens on, for the given pids only. */
export type ListenProbe = (pids: readonly number[]) => Promise<Map<number, number[]>>;

async function run(argv: string[]): Promise<{ code: number; out: string } | undefined> {
  try {
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, out };
  } catch {
    return undefined;
  }
}

/**
 * Parse `ps -A -ww -o pid=PID,ppid=PPID,ucomm=UCOMM,args=ARGS`. The header gives the width of the UCOMM column
 * (process names may contain spaces: `Claude Helper`); lines without a header (pid and ppid only) parse too.
 */
export function parseProcessTree(out: string): ProcessTree {
  const tree = { children: new Map<number, number[]>(), commands: new Map<number, ProcessCommand>() };
  const lines = out.split("\n");
  const header = lines.find((l) => /\bUCOMM\b/.test(l) && /\bARGS\b/.test(l));
  const commWidth = header ? header.indexOf("ARGS") - header.indexOf("UCOMM") - 1 : undefined;
  for (const line of lines) {
    if (line === header) continue;
    const m = /^\s*(\d+)\s+(\d+)(?: (.*))?$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const list = tree.children.get(ppid) ?? [];
    list.push(pid);
    tree.children.set(ppid, list);
    const rest = m[3];
    if (rest === undefined || rest.trim() === "") continue;
    const comm = commWidth && commWidth > 0 ? rest.slice(0, commWidth).trim() : (rest.trim().split(/\s+/)[0] ?? "");
    const args = commWidth && commWidth > 0 ? rest.slice(commWidth + 1).trim() : rest.trim();
    tree.commands.set(pid, { comm, args });
  }
  return tree;
}

export const systemProcessTree: ProcessTreeProbe = async () => {
  const reader = processReader();
  if (!reader) return psProcessTree();
  const children = new Map<number, number[]>();
  const names = new Map<number, string>();
  for (const p of reader.list()) {
    names.set(p.pid, p.comm);
    const list = children.get(p.ppid);
    if (list) list.push(p.pid);
    else children.set(p.ppid, [p.pid]);
  }
  // Command lines are read one process at a time: only for the few that are asked about.
  const get = (pid: number): ProcessCommand | undefined => {
    const comm = names.get(pid);
    return comm === undefined ? undefined : { comm, args: reader.args(pid) ?? `(${comm})` };
  };
  return { children, commands: { get } };
};

/** The same through `ps -A`. */
export const psProcessTree: ProcessTreeProbe = async () => {
  const r = await run(["ps", "-A", "-ww", "-o", "pid=PID,ppid=PPID,ucomm=UCOMM,args=ARGS"]);
  return r && r.code === 0 ? parseProcessTree(r.out) : undefined;
};

/** A claude process (its binary or `node …/cli.js`); unknown commands are not. */
export function isClaudeProcess(tree: ProcessTree, pid: number): boolean {
  const c = tree.commands.get(pid);
  return c !== undefined && isClaudeCommand(c.comm, c.args);
}

/**
 * `root` and every process below it (cycles and runaway trees are cut). `skip`: a process for which it answers true
 * is left out together with everything below it.
 */
export function descendants(tree: ProcessTree, root: number, skip?: (pid: number) => boolean): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length > 0 && out.length < 10_000) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (skip?.(pid)) continue;
    out.push(pid);
    for (const child of tree.children.get(pid) ?? []) stack.push(child);
  }
  return out;
}

/** The user's processes of a pane: its process tree without claude and what claude started (MCP servers, …). */
export function userProcesses(tree: ProcessTree, root: number): number[] {
  return descendants(tree, root, (pid) => isClaudeProcess(tree, pid));
}

/** Parse `lsof -F pn` output: `p<pid>` starts a process, `n<addr>:<port>` is one listening socket. */
export function parseLsofListen(out: string): Map<number, number[]> {
  const ports = new Map<number, number[]>();
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) {
      const n = Number(line.slice(1));
      pid = Number.isInteger(n) && n > 0 ? n : undefined;
      continue;
    }
    if (!line.startsWith("n") || pid === undefined) continue;
    const m = /:(\d{1,5})$/.exec(line);
    const port = m ? Number(m[1]) : Number.NaN;
    if (!(port > 0 && port < 65536)) continue;
    const list = ports.get(pid) ?? [];
    if (!list.includes(port)) list.push(port);
    ports.set(pid, list);
  }
  return ports;
}

export const systemListenProbe: ListenProbe = async (pids) => {
  const reader = processReader();
  if (!reader) return lsofListenProbe(pids);
  const ports = new Map<number, number[]>();
  for (const pid of pids) {
    const list = Number.isInteger(pid) && pid > 0 ? reader.listeningPorts(pid) : [];
    if (list.length > 0) ports.set(pid, list);
  }
  return ports;
};

/** The same through `lsof`. */
export const lsofListenProbe: ListenProbe = async (pids) => {
  const list = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (list.length === 0) return new Map();
  // -a: all conditions (TCP, LISTEN, these pids); -n/-P: no DNS / service names. Exit 1 = nothing found.
  const r = await run(["lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", list.join(","), "-F", "pn"]);
  return r ? parseLsofListen(r.out) : new Map();
};

/** Sorted, unique. */
export function portSet(lists: Iterable<readonly number[]>): number[] {
  const all = new Set<number>();
  for (const l of lists) for (const p of l) all.add(p);
  return [...all].sort((a, b) => a - b);
}

export function samePorts(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((p, i) => p === y[i]);
}
