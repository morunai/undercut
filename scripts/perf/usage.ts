/** Per-process accounting without sudo, and the small number helpers of the daemon scenarios. */
import { dlopen, FFIType } from "bun:ffi";

/** Totals of one process since it started (`proc_pid_rusage`, allowed for the user's own processes). */
export interface Usage {
  /** User + system CPU of the process itself. */
  cpuMs: number;
  /** The same of every child it has waited for, with their own children. */
  childCpuMs: number;
  /** Times a timer or an interrupt woke it: what a mostly idle process costs a battery. */
  wakeups: number;
  /** Instructions retired by the process: hardly depends on what else the machine does, unlike CPU time. */
  instructions: number;
  /** Bytes the process asked to write to files. */
  logicalWrites: number;
  rssMb: number;
}

const libc = dlopen("/usr/lib/libSystem.B.dylib", {
  proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
});
const timebase = new Uint32Array(2);
libc.symbols.mach_timebase_info(timebase);
const MS_PER_TICK = (timebase[0] as number) / (timebase[1] as number) / 1e6;

/** `rusage_info_v4` of <sys/resource.h>: a 16-byte uuid, then u64 fields (index = position after the uuid). */
export function usage(pid: number): Usage {
  const buf = new BigUint64Array(64);
  if (libc.symbols.proc_pid_rusage(pid, 4, buf) !== 0) throw new Error(`process ${pid} is gone`);
  const field = (i: number) => Number(buf[2 + i]);
  return {
    cpuMs: (field(0) + field(1)) * MS_PER_TICK,
    childCpuMs: (field(10) + field(11)) * MS_PER_TICK,
    wakeups: field(3),
    instructions: field(29),
    logicalWrites: field(27),
    rssMb: field(6) / 1024 / 1024,
  };
}

export const round = (n: number, digits = 1): number => +n.toFixed(digits);

export function percentile(xs: readonly number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
}
