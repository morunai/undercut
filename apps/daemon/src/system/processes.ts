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

export interface ProcessReader {
  /** Every process on the Mac. */
  list(): ProcessEntry[];
  get(pid: number): ProcessEntry | undefined;
  /** Children of `ppid` right now, by pid. */
  children(ppid: number): ProcessEntry[];
  /** Processes on a terminal (ProcessEntry.terminal), by pid. */
  onTerminal(device: number): ProcessEntry[];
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
const KERN_PROC_PID = 1;
const KERN_PROC_TTY = 4;
const KERN_PROCARGS2 = 49;
/** `struct kinfo_proc`: the same on arm64 and x86_64 (`ps`, the ABI of every macOS since 10.5). */
const KINFO = { size: 648, startedAt: 0, pid: 40, comm: 243, commMax: 16, ppid: 560, pgid: 564, tty: 572, tpgid: 576 };
const NODEV = -1;

// <sys/proc_info.h>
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
/** KERN_ARGMAX of macOS: no command line is longer. */
const ARGS_MAX = 1 << 20;

interface Lib {
  sysctl(mib: Int32Array, out: Uint8Array, size: BigUint64Array): number;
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
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pidfdinfo: { args: [i32, i32, i32, ptr, i32], returns: i32 },
    devname: { args: [i32, i32], returns: cstring },
  });
  return {
    sysctl: (mib, out, size) => lib.symbols.sysctl(mib, mib.length, out, size, null, 0n),
    pidInfo: (pid, flavor, out) => lib.symbols.proc_pidinfo(pid, flavor, 0n, out, out.length),
    pidFdInfo: (pid, fd, flavor, out) => lib.symbols.proc_pidfdinfo(pid, fd, flavor, out, out.length),
    devname: (device) => lib.symbols.devname(device, S_IFCHR)?.toString() || undefined,
  };
}

/** `ps` prints a control character as a backslash and three octal digits, so an entry stays one line. */
const printable = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters meant.
  s.replace(/[\x00-\x1f\x7f]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);

class DarwinProcesses implements ProcessReader {
  private readonly size = new BigUint64Array(1);
  /** Room for the process table; grows with it. */
  private table = Buffer.from(new ArrayBuffer(KINFO.size * 2048));
  private argsBuffer = Buffer.alloc(64 * 1024);
  private fds = Buffer.alloc(FDINFO.size * 256);
  private readonly socket = Buffer.alloc(SOCKET.size);
  private readonly terminals = new Map<number, string | undefined>();

  constructor(private readonly lib: Lib) {}

  list(): ProcessEntry[] {
    return this.read(KERN_PROC_ALL, 0);
  }

  get(pid: number): ProcessEntry | undefined {
    return this.read(KERN_PROC_PID, pid)[0];
  }

  children(ppid: number): ProcessEntry[] {
    return this.read(KERN_PROC_ALL, 0, ppid);
  }

  onTerminal(device: number): ProcessEntry[] {
    return this.read(KERN_PROC_TTY, device);
  }

  terminalName(device: number): string | undefined {
    let name = this.terminals.get(device);
    if (name === undefined) {
      name = this.lib.devname(device);
      this.terminals.set(device, name);
    }
    return name;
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

  /** Entries of one KERN_PROC query by pid, only the children of `ppid` when given. Throws when it cannot be read. */
  private read(what: number, arg: number, ppid?: number): ProcessEntry[] {
    const mib = new Int32Array([CTL_KERN, KERN_PROC, what, arg]);
    let n = this.sysctl(mib, this.table);
    // Too small: more processes than ever before.
    for (let i = 0; n < 0 && i < 4; i++) {
      this.table = Buffer.from(new ArrayBuffer(this.table.length * 2));
      n = this.sysctl(mib, this.table);
    }
    if (n < 0) throw new Error("the process list could not be read (sysctl)");
    const b = this.table;
    // The fields are aligned: read as words, which matters with a thousand processes every few seconds.
    const words = new Int32Array(b.buffer, b.byteOffset, n >> 2);
    const word = (at: number, field: number) => words[(at + field) >> 2] as number;
    const out: ProcessEntry[] = [];
    for (let at = 0; at + KINFO.size <= n; at += KINFO.size) {
      const parent = word(at, KINFO.ppid);
      if (ppid !== undefined && parent !== ppid) continue;
      const terminal = word(at, KINFO.tty);
      out.push({
        pid: word(at, KINFO.pid),
        ppid: parent,
        pgid: word(at, KINFO.pgid),
        tpgid: word(at, KINFO.tpgid),
        ...(terminal !== NODEV ? { terminal } : {}),
        comm: cString(b, at + KINFO.comm, KINFO.commMax),
        // tv_sec, 64 bits: the low word lasts until 2106.
        startedAt: word(at, KINFO.startedAt) >>> 0,
      });
    }
    return out.sort((x, y) => x.pid - y.pid);
  }
}

function cString(b: Buffer, at: number, max: number): string {
  const nul = b.indexOf(0, at);
  return b.toString("utf8", at, nul >= 0 && nul < at + max ? nul : at + max);
}

/** The layouts above still fit this system: this process as it knows itself. */
function describesSelf(reader: ProcessReader): boolean {
  const me = reader.get(process.pid);
  return (
    me !== undefined &&
    me.pid === process.pid &&
    me.ppid === process.ppid &&
    me.comm.length > 0 &&
    Math.abs(me.startedAt - (Date.now() / 1000 - process.uptime())) < 3600 &&
    (reader.args(process.pid)?.length ?? 0) > 0 &&
    reader.cwd(process.pid) !== undefined &&
    reader.list().some((p) => p.pid === process.pid)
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
