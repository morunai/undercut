/**
 * Output pacing for one attach client's PTY (QA 2026-12-15 P1: `cat` of 50 MB took 1.16 s in the app, 0.97 s in
 * Terminal.app, at 140% app CPU).
 *
 * A flood makes tmux write its client's tty in tiny pieces (~10 bytes: 40 000 writes for `cat` of 50 MB). Read as
 * fast as they come, every piece became a WebSocket frame (the app spent ~1.7 CPU-s receiving 46 000 frames) and tmux
 * kept redrawing the client instead of parsing the pane (1.10 s against 0.91 s with no client attached).
 *
 * - Coalescing: the first chunk after a quiet moment goes out at once (keystroke echo is never delayed); chunks
 *   arriving within COALESCE_MS of a send are joined into one frame.
 * - Whole redraws: tmux hides and shows the cursor in a write of its own some 200 µs after a redraw, and macOS hands over
 *   at most FULL_READ bytes of a terminal per read, some 50 µs apart. Sent as they come, a step of the wheel was drawn
 *   twice: 1024 bytes of it at once, the rest COALESCE_MS later. So output that begins with REDRAW bytes or more (no
 *   echo of a key) waits for the read that ends the write, and SETTLE_MS more.
 * - Flood pacing: more than FLOOD_CHUNKS chunks within FLOOD_WINDOW_MS suspend the tty's output (`tcflow(TCOOFF)`,
 *   as Ctrl-S would, but out of band) for STOP_MS. tmux's writes then back up, it notices the client can't keep up
 *   and skips redraws until the next frame: the producer finishes as fast as without a client. Typed input resumes
 *   output at once. Needs bun:ffi (libSystem's `tcflow`); where that is unavailable (a hardened runtime without
 *   the JIT, not macOS) only coalescing applies.
 * - Holding: while the client's connection is behind (ws.ts), the tty stays suspended the same way, also for typed
 *   input. What was read before still goes out in order; tmux drops the redraws in between and paints the current
 *   screen once output flows again, so a slow phone sees the present, not a backlog.
 */

export const COALESCE_MS = 4;
/** What one read of a macOS pty returns at most: a chunk of this size is probably not the end of a write. */
export const FULL_READ = 1024;
/** Output that begins with less goes out at once: the echo of a key takes some ten bytes. */
export const REDRAW = 256;
/** How long the end of a redraw waits for the cursor. */
export const SETTLE_MS = 1;
/** A frame is sent without waiting once this much is pending. */
export const MAX_FRAME = 256 * 1024;
export const FLOOD_WINDOW_MS = 16;
export const FLOOD_CHUNKS = 32;
export const STOP_MS = 16;

/** Suspends / resumes the output of one tty (the attach client's). */
export interface TtyFlow {
  stop(): void;
  resume(): void;
  close(): void;
}

export interface PacerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: PacerClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class OutputPacer {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private lastSent = Number.NEGATIVE_INFINITY;
  private flushTimer: unknown;
  /** `pending` began with a redraw after a quiet moment: `open` until a read that is not full ends that write. */
  private redraw: "open" | "ended" | undefined;
  private windowStart = Number.NEGATIVE_INFINITY;
  private windowChunks = 0;
  private resumeTimer: unknown;
  private flow: TtyFlow | undefined;
  private held = false;
  private closed = false;
  /** Times output was suspended (diagnostics, tests). */
  stops = 0;

  constructor(
    private readonly send: (chunk: Uint8Array) => void,
    private readonly clock: PacerClock = realClock,
  ) {}

  /** Flood pacing needs the client's tty; until then (or without it) only coalescing applies. */
  setFlow(flow: TtyFlow | undefined): void {
    if (this.closed) {
      flow?.close();
      return;
    }
    this.flow?.close();
    this.flow = flow;
    if (this.held) this.suspend();
  }

  /** The client's connection is behind (true) or has caught up (false). */
  hold(on: boolean): void {
    if (this.closed || on === this.held) return;
    this.held = on;
    if (on) this.suspend();
    else this.resume();
  }

  data(chunk: Uint8Array): void {
    if (this.closed) return;
    const now = this.clock.now();
    this.pace(now);
    const full = chunk.length % FULL_READ === 0;
    if (this.pending.length === 0 && now - this.lastSent >= COALESCE_MS) {
      if (chunk.length < REDRAW) {
        this.lastSent = now;
        this.send(chunk);
        return;
      }
      this.redraw = "open";
    }
    // Copied: the reader may reuse its buffer once the callback returns.
    this.pending.push(chunk.slice());
    this.pendingBytes += chunk.length;
    if (this.pendingBytes >= MAX_FRAME) {
      this.flush();
      return;
    }
    if (this.redraw === "open" && !full) {
      this.redraw = "ended";
      this.flushIn(SETTLE_MS);
    } else if (this.flushTimer === undefined) {
      this.flushIn(this.redraw ? COALESCE_MS : Math.max(0, COALESCE_MS - (now - this.lastSent)));
    }
  }

  private flushIn(ms: number): void {
    if (this.flushTimer !== undefined) this.clock.clearTimeout(this.flushTimer);
    this.flushTimer = this.clock.setTimeout(() => this.flush(), ms);
  }

  /** The user typed: output flows again at once (the echo must not wait for the pacing frame), unless held. */
  noteInput(): void {
    if (this.resumeTimer !== undefined) this.resume();
  }

  /** Sends what is pending and lifts a suspension; nothing is sent afterwards. */
  close(): void {
    if (this.closed) return;
    this.flush();
    if (this.held || this.resumeTimer !== undefined) {
      this.held = false;
      this.resume();
    }
    this.closed = true;
    this.flow?.close();
    this.flow = undefined;
  }

  private flush(): void {
    this.redraw = undefined;
    if (this.flushTimer !== undefined) {
      this.clock.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pending.length === 0) return;
    const out = this.pending.length === 1 ? (this.pending[0] as Uint8Array) : Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    this.lastSent = this.clock.now();
    this.send(out);
  }

  private pace(now: number): void {
    if (now - this.windowStart > FLOOD_WINDOW_MS) {
      this.windowStart = now;
      this.windowChunks = 0;
    }
    this.windowChunks++;
    if (this.windowChunks <= FLOOD_CHUNKS || this.resumeTimer !== undefined || this.held) return;
    if (!this.suspend()) return;
    this.resumeTimer = this.clock.setTimeout(() => this.resume(), STOP_MS);
  }

  private suspend(): boolean {
    if (!this.flow) return false;
    try {
      this.flow.stop();
    } catch {
      return false;
    }
    this.stops++;
    return true;
  }

  private resume(): void {
    if (this.resumeTimer !== undefined) {
      this.clock.clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    this.windowStart = this.clock.now();
    this.windowChunks = 0;
    if (this.held) return;
    try {
      this.flow?.resume();
    } catch {
      // the tty is gone
    }
  }
}

interface Libc {
  open(path: Uint8Array, flags: number): number;
  tcflow(fd: number, action: number): number;
  close(fd: number): number;
}

let libc: Libc | null | undefined;

/** libSystem through bun:ffi, once; null where unavailable. */
function loadLibc(): Libc | null {
  if (libc !== undefined) return libc;
  libc = null;
  if (process.platform !== "darwin" || process.env.CCX_PTY_PACING === "0") return libc;
  try {
    // Required lazily: a runtime without the JIT throws here (caught), and other platforms never load it.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
      tcflow: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    libc = {
      open: (path, flags) => lib.symbols.open(path, flags),
      tcflow: (fd, action) => lib.symbols.tcflow(fd, action),
      close: (fd) => lib.symbols.close(fd),
    };
  } catch {
    libc = null;
  }
  return libc;
}

// macOS <fcntl.h> / <termios.h>
const O_RDWR = 0x2;
const O_NONBLOCK = 0x4;
const O_NOCTTY = 0x20000;
const TCOOFF = 1;
const TCOON = 2;

/** Output flow control of the tty at `path` (`/dev/ttysNNN`), or undefined where unavailable. */
export function ttyFlow(path: string): TtyFlow | undefined {
  if (!/^\/dev\/tty[A-Za-z0-9]+$/.test(path)) return undefined;
  const c = loadLibc();
  if (!c) return undefined;
  const fd = c.open(Buffer.from(`${path}\0`), O_RDWR | O_NOCTTY | O_NONBLOCK);
  if (fd < 0) return undefined;
  let open = true;
  let stopped = false;
  return {
    stop() {
      if (open && !stopped && c.tcflow(fd, TCOOFF) === 0) stopped = true;
    },
    resume() {
      if (open && stopped) {
        c.tcflow(fd, TCOON);
        stopped = false;
      }
    },
    close() {
      if (!open) return;
      if (stopped) c.tcflow(fd, TCOON);
      open = false;
      c.close(fd);
    },
  };
}
