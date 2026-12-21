/**
 * The Mac's processes, read from the kernel in this process (libSystem through bun:ffi) instead of by starting `ps` and
 * `lsof`. The periodic jobs ask every few seconds what runs in every tab, and there the programs cost far more than the
 * daemon itself: `ps -A` about 36 ms of CPU and `lsof` 18 ms, against 0.1 ms for the same table from `sysctl` and
 * microseconds for one process's sockets. No privileges are involved: the calls are the ones `ps` and `lsof` make, and
 * like `lsof` they only see into the user's own processes.
 *
 * `processReader()` is undefined where this is not available (not macOS, a runtime without the JIT, CCX_NATIVE_PS=0,
 * or a self-check that fails): callers then run the programs as before.
 */

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  /** Foreground process group of its terminal; 0 or less without one. */
  tpgid: number;
  /** Device of its terminal (`onTerminal`); undefined without one. */
  terminal?: number;
  /** `ps -o ucomm`: the first 16 bytes of the program's name. */
  comm: string;
  /** Start time (epoch, seconds): with the pid, the process identity. */
  startedAt: number;
}

/** Every process on the Mac at one moment. */
export interface ProcessTable {
  /** By pid. */
  list(): ProcessEntry[];
  get(pid: number): ProcessEntry | undefined;
  /** Pids of the children of `ppid`, ascending. */
  children(ppid: number): readonly number[];
  /** Processes on a terminal (ProcessEntry.terminal), by pid. */
  onTerminal(device: number): ProcessEntry[];
}

/** Jobs whose timers fire together share a table this old (ProcessReader.table). */
export const TICK_MS = 5;

export interface ProcessReader {
  /** The processes now, or as read up to `maxAgeMs` ago: jobs that run on the same tick read them once. */
  table(maxAgeMs?: number): ProcessTable;
  /** Children of `ppid` now, by pid, without reading everybody else. Another user's have their pid only. */
  childrenOf(ppid: number): (Partial<ProcessEntry> & { pid: number })[];
  /** `ttys003`. */
  terminalName(device: number): string | undefined;
  /** `ps -o args -ww`; undefined when it cannot be read (gone, a zombie, another user's). */
  args(pid: number): string | undefined;
  /** Current folder; undefined when it cannot be read. */
  cwd(pid: number): string | undefined;
  /** TCP ports the process listens on (`lsof -iTCP -sTCP:LISTEN`). */
  listeningPorts(pid: number): number[];
}

// <sys/sysctl.h>
const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_ALL = 0;
const KERN_PROCARGS2 = 49;
/** `struct kinfo_proc`: the same on arm64 and x86_64 (`ps`, the ABI of every macOS since 10.5). */
const KINFO = { size: 648, startedAt: 0, pid: 40, comm: 243, commMax: 16, ppid: 560, pgid: 564, tty: 572, tpgid: 576 };
const NODEV = -1;
/**
 * What is kept of each process, in words: `struct kinfo_proc` fields, all aligned, and the five words the name is in (it
 * starts at their fourth byte).
 */
const FIELDS = [KINFO.pid, KINFO.ppid, KINFO.pgid, KINFO.tpgid, KINFO.tty, KINFO.startedAt];
const ROW = { size: FIELDS.length + 5, pid: 0, ppid: 1, pgid: 2, tpgid: 3, tty: 4, startedAt: 5, comm: FIELDS.length };
const NAME_WORDS = KINFO.comm >> 2;

// <sys/proc_info.h>
const PROC_PPID_ONLY = 6;
const PROC_PIDTBSDINFO = 3;
/** `struct proc_bsdinfo`. */
const BSDINFO = { size: 136, ppid: 16, comm: 48, commMax: 16, pgid: 100, tty: 108, tpgid: 112, startedAt: 120 };
const PROC_PIDLISTFDS = 1;
const PROC_PIDVNODEPATHINFO = 9;
const PROC_PIDFDSOCKETINFO = 3;
const PROX_FDTYPE_SOCKET = 2;
const FDINFO = { size: 8, fd: 0, type: 4 };
/** `struct socket_fdinfo`: psi.soi_kind, and of psi.soi_proto.pri_tcp the local port (network order) and state. */
const SOCKET = { size: 792, kind: 256, localPort: 268, tcpState: 344, kindTcp: 2, listen: 1 };
/** `struct proc_vnodepathinfo`: pvi_cdir.vip_path. */
const VNODE_PATHS = { size: 2352, cwd: 152, pathMax: 1024 };

const S_IFCHR = 0o020000;
const PTY_MAJOR = 16;
/** KERN_ARGMAX of macOS: no command line is longer. */
const ARGS_MAX = 1 << 20;

interface Lib {
  sysctl(mib: Int32Array, out: Uint8Array, size: BigUint64Array): number;
  listPids(type: number, arg: number, out: Uint8Array): number;
  pidInfo(pid: number, flavor: number, out: Uint8Array): number;
  pidFdInfo(pid: number, fd: number, flavor: number, out: Uint8Array): number;
  devname(device: number): string | undefined;
}

function loadLib(): Lib {
  // Required lazily: a runtime without the JIT throws here (caught), and other platforms never load it.
  const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
  const { i32, u32, u64, ptr, cstring } = FFIType;
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: [ptr, u32, ptr, ptr, ptr, u64], returns: i32 },
    proc_listpids: { args: [u32, u32, ptr, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pidfdinfo: { args: [i32, i32, i32, ptr, i32], returns: i32 },
    devname: { args: [i32, i32], returns: cstring },
  });
  return {
    sysctl: (mib, out, size) => lib.symbols.sysctl(mib, mib.length, out, size, null, 0n),
    listPids: (type, arg, out) => lib.symbols.proc_listpids(type, arg, out, out.length),
    pidInfo: (pid, flavor, out) => lib.symbols.proc_pidinfo(pid, flavor, 0n, out, out.length),
    pidFdInfo: (pid, fd, flavor, out) => lib.symbols.proc_pidfdinfo(pid, fd, flavor, out, out.length),
    devname: (device) => lib.symbols.devname(device, S_IFCHR)?.toString() || undefined,
  };
}

/** `ps` prints a control character as a backslash and three octal digits, so an entry stays one line. */
const printable = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters meant.
  s.replace(/[\x00-\x1f\x7f]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);

/** Names are decoded, and objects made, only for the processes somebody asks about. */
class Table implements ProcessTable {
  private readonly bytes: Buffer;
  private index: Map<number, number> | undefined;
  private byParent: Map<number, number[]> | undefined;

  /** `rows`: ROW.size words per process, by pid. */
  constructor(private readonly rows: Int32Array) {
    this.bytes = Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength);
  }

  list(): ProcessEntry[] {
    const out: ProcessEntry[] = [];
    for (let at = 0; at < this.rows.length; at += ROW.size) out.push(this.entry(at));
    return out;
  }

  get(pid: number): ProcessEntry | undefined {
    if (!this.index) {
      this.index = new Map();
      for (let at = 0; at < this.rows.length; at += ROW.size) this.index.set(this.rows[at + ROW.pid] as number, at);
    }
    const at = this.index.get(pid);
    return at === undefined ? undefined : this.entry(at);
  }

  children(ppid: number): readonly number[] {
    if (!this.byParent) {
      this.byParent = new Map();
      for (let at = 0; at < this.rows.length; at += ROW.size) {
        const parent = this.rows[at + ROW.ppid] as number;
        const list = this.byParent.get(parent);
        if (list) list.push(this.rows[at + ROW.pid] as number);
        else this.byParent.set(parent, [this.rows[at + ROW.pid] as number]);
      }
    }
    return this.byParent.get(ppid) ?? [];
  }

  onTerminal(device: number): ProcessEntry[] {
    const out: ProcessEntry[] = [];
    for (let at = 0; at < this.rows.length; at += ROW.size) {
      if (this.rows[at + ROW.tty] === device) out.push(this.entry(at));
    }
    return out;
  }

  private entry(at: number): ProcessEntry {
    const word = (field: number) => this.rows[at + field] as number;
    const terminal = word(ROW.tty);
    return {
      pid: word(ROW.pid),
      ppid: word(ROW.ppid),
      pgid: word(ROW.pgid),
      tpgid: word(ROW.tpgid),
      ...(terminal !== NODEV ? { terminal } : {}),
      comm: cString(this.bytes, (at + ROW.comm) * 4 + (KINFO.comm & 3), KINFO.commMax),
      // tv_sec, 64 bits: the low word lasts until 2106.
      startedAt: word(ROW.startedAt) >>> 0,
    };
  }
}

class DarwinProcesses implements ProcessReader {
  private readonly size = new BigUint64Array(1);
  /** Room for the process table; grows with it. */
  private raw = Buffer.from(new ArrayBuffer(KINFO.size * 2048));
  private last: { table: ProcessTable; at: number } | undefined;
  private argsBuffer = Buffer.alloc(64 * 1024);
  private fds = Buffer.alloc(FDINFO.size * 256);
  private readonly socket = Buffer.alloc(SOCKET.size);
  private readonly bsdinfo = Buffer.alloc(BSDINFO.size);
  private readonly terminals = new Map<number, string | undefined>();

  constructor(private readonly lib: Lib) {}

  table(maxAgeMs = 0): ProcessTable {
    if (this.last && maxAgeMs > 0 && performance.now() - this.last.at <= maxAgeMs) return this.last.table;
    const at = performance.now();
    this.last = { table: this.read(), at };
    return this.last.table;
  }

  childrenOf(ppid: number): (Partial<ProcessEntry> & { pid: number })[] {
    let pids = Buffer.alloc(4 * 256);
    let n = this.lib.listPids(PROC_PPID_ONLY, ppid, pids);
    while (n >= pids.length) {
      pids = Buffer.alloc(pids.length * 4);
      n = this.lib.listPids(PROC_PPID_ONLY, ppid, pids);
    }
    const out: (Partial<ProcessEntry> & { pid: number })[] = [];
    const b = this.bsdinfo;
    for (let i = 0; i + 4 <= n; i += 4) {
      const pid = pids.readInt32LE(i);
      if (pid <= 0) continue;
      if (this.lib.pidInfo(pid, PROC_PIDTBSDINFO, b) < BSDINFO.size) {
        out.push({ pid });
        continue;
      }
      const terminal = b.readInt32LE(BSDINFO.tty);
      out.push({
        pid,
        ppid: b.readInt32LE(BSDINFO.ppid),
        pgid: b.readInt32LE(BSDINFO.pgid),
        tpgid: b.readInt32LE(BSDINFO.tpgid),
        ...(terminal !== NODEV ? { terminal } : {}),
        comm: cString(b, BSDINFO.comm, BSDINFO.commMax),
        startedAt: b.readUInt32LE(BSDINFO.startedAt),
      });
    }
    return out.sort((x, y) => x.pid - y.pid);
  }

  terminalName(device: number): string | undefined {
    // Every pseudo-terminal; asking for a name reads all of /dev first.
    if (device >>> 24 === PTY_MAJOR) return `ttys${String(device & 0xffffff).padStart(3, "0")}`;
    if (!this.terminals.has(device)) this.terminals.set(device, this.lib.devname(device));
    return this.terminals.get(device);
  }

  args(pid: number): string | undefined {
    const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
    let n = this.sysctl(mib, this.argsBuffer);
    // The kernel fills what fits and says nothing about the rest: a full buffer is read again with room for any.
    if (n >= this.argsBuffer.length && this.argsBuffer.length < ARGS_MAX) {
      this.argsBuffer = Buffer.alloc(ARGS_MAX);
      n = this.sysctl(mib, this.argsBuffer);
    }
    if (n < 4) return undefined;
    // argc, the program's path, padding, then argc strings (and the environment).
    const b = this.argsBuffer;
    const argc = b.readInt32LE(0);
    let at = b.indexOf(0, 4);
    while (at >= 0 && at < n && b[at] === 0) at++;
    if (at < 0) return undefined;
    const words: string[] = [];
    while (words.length < argc && at < n) {
      const nul = b.indexOf(0, at);
      const end = nul < 0 || nul > n ? n : nul;
      words.push(b.toString("utf8", at, end));
      at = end + 1;
    }
    return words.length > 0 ? printable(words.join(" ").trimEnd()) : undefined;
  }

  cwd(pid: number): string | undefined {
    const out = Buffer.alloc(VNODE_PATHS.size);
    if (this.lib.pidInfo(pid, PROC_PIDVNODEPATHINFO, out) < VNODE_PATHS.size) return undefined;
    return cString(out, VNODE_PATHS.cwd, VNODE_PATHS.pathMax) || undefined;
  }

  listeningPorts(pid: number): number[] {
    let n = this.lib.pidInfo(pid, PROC_PIDLISTFDS, this.fds);
    while (n >= this.fds.length) {
      this.fds = Buffer.alloc(this.fds.length * 4);
      n = this.lib.pidInfo(pid, PROC_PIDLISTFDS, this.fds);
    }
    const ports: number[] = [];
    for (let i = 0; i + FDINFO.size <= n; i += FDINFO.size) {
      if (this.fds.readUInt32LE(i + FDINFO.type) !== PROX_FDTYPE_SOCKET) continue;
      const s = this.socket;
      const fd = this.fds.readInt32LE(i + FDINFO.fd);
      if (this.lib.pidFdInfo(pid, fd, PROC_PIDFDSOCKETINFO, s) < SOCKET.size) continue;
      if (s.readInt32LE(SOCKET.kind) !== SOCKET.kindTcp || s.readInt32LE(SOCKET.tcpState) !== SOCKET.listen) continue;
      const port = s.readUInt16BE(SOCKET.localPort);
      if (port > 0 && !ports.includes(port)) ports.push(port);
    }
    return ports;
  }

  /** Bytes written to `out`, or -1. */
  private sysctl(mib: Int32Array, out: Uint8Array): number {
    this.size[0] = BigInt(out.length);
    return this.lib.sysctl(mib, out, this.size) === 0 ? Number(this.size[0]) : -1;
  }

  /** Throws when the kernel does not answer. */
  private read(): ProcessTable {
    const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]);
    let n = this.sysctl(mib, this.raw);
    // Too small: more processes than ever before.
    for (let i = 0; n < 0 && i < 4; i++) {
      this.raw = Buffer.from(new ArrayBuffer(this.raw.length * 2));
      n = this.sysctl(mib, this.raw);
    }
    if (n < KINFO.size) throw new Error("the process list could not be read (sysctl)");
    const from = new Int32Array(this.raw.buffer, this.raw.byteOffset, n >> 2);
    const stride = KINFO.size >> 2;
    const count = Math.floor(from.length / stride);
    // By pid: the position travels in the low digits.
    const order = new Float64Array(count);
    for (let i = 0; i < count; i++) order[i] = (from[i * stride + (KINFO.pid >> 2)] as number) * count + i;
    order.sort();
    const rows = new Int32Array(count * ROW.size);
    let to = 0;
    for (const key of order) {
      const at = (key % count) * stride;
      for (const field of FIELDS) rows[to++] = from[at + (field >> 2)] as number;
      for (let i = 0; i < 5; i++) rows[to++] = from[at + NAME_WORDS + i] as number;
    }
    return new Table(rows);
  }
}

function cString(b: Buffer, at: number, max: number): string {
  const nul = b.indexOf(0, at);
  return b.toString("utf8", at, nul >= 0 && nul < at + max ? nul : at + max);
}

/** The layouts above still fit this system: this process as it knows itself. */
function describesSelf(reader: ProcessReader): boolean {
  const me = reader.table().get(process.pid);
  return (
    me !== undefined &&
    me.pid === process.pid &&
    me.ppid === process.ppid &&
    me.comm.length > 0 &&
    Math.abs(me.startedAt - (Date.now() / 1000 - process.uptime())) < 3600 &&
    (reader.args(process.pid)?.length ?? 0) > 0 &&
    reader.cwd(process.pid) !== undefined
  );
}

let reader: ProcessReader | null | undefined;

/** The reader, set up once; undefined where unavailable. */
export function processReader(): ProcessReader | undefined {
  if (process.env.CCX_NATIVE_PS === "0") return undefined;
  if (reader === undefined) {
    reader = null;
    if (process.platform === "darwin") {
      try {
        const r = new DarwinProcesses(loadLib());
        if (describesSelf(r)) reader = r;
      } catch {
        reader = null;
      }
    }
  }
  return reader ?? undefined;
}
