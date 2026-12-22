/** Long work on the event loop, in slices: HTTP, WebSocket and PTY traffic is served in between. */
import { read } from "node:fs";

/** Work done without a pause (ms). A keystroke waits at most about this long. */
const SLICE_MS = 4;

/** The rest of the event loop runs once. */
export const nextTurn = (): Promise<void> => new Promise((ok) => setImmediate(ok));

/** `await slice.pause()` in a loop: returns at once until the slice is used up, then lets the loop run. */
export class WorkSlice {
  private since = performance.now();

  get used(): boolean {
    return performance.now() - this.since >= SLICE_MS;
  }

  async pause(): Promise<void> {
    if (!this.used) return;
    await nextTurn();
    this.since = performance.now();
  }
}

/** `readSync` without blocking the loop: bytes read into `buf` from `at` on (0 at the end of the file). */
export function readAsync(fd: number, buf: Buffer, at: number, length: number, position: number): Promise<number> {
  return new Promise((ok, fail) => read(fd, buf, at, length, position, (err, got) => (err ? fail(err) : ok(got))));
}
