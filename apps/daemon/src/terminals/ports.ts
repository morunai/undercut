/**
 * Listening TCP ports of the processes in a tmux pane (child terminals and thread panes): one `ps` for the process
 * tree and one `lsof` restricted to the panes' descendants, per pass.
 */

/** ppid → child pids. */
export type ProcessTree = Map<number, number[]>;

/** Every process's parent (`ps -A -o pid=,ppid=`); undefined when ps cannot run. */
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

export function parseProcessTree(out: string): ProcessTree {
  const tree: ProcessTree = new Map();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const list = tree.get(ppid) ?? [];
    list.push(pid);
    tree.set(ppid, list);
  }
  return tree;
}

export const systemProcessTree: ProcessTreeProbe = async () => {
  const r = await run(["ps", "-A", "-o", "pid=,ppid="]);
  return r && r.code === 0 ? parseProcessTree(r.out) : undefined;
};

/** `root` and every process below it (cycles and runaway trees are cut). */
export function descendants(tree: ProcessTree, root: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length > 0 && out.length < 10_000) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    for (const child of tree.get(pid) ?? []) stack.push(child);
  }
  return out;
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
