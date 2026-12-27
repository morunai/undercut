import { describe, expect, test } from "bun:test";
import {
  COALESCE_MS,
  FLOOD_CHUNKS,
  FULL_READ,
  MAX_FRAME,
  OutputPacer,
  type PacerClock,
  REDRAW,
  SETTLE_MS,
  STOP_MS,
  type TtyFlow,
  ttyFlow,
} from "./pacing";

/** A manual clock: timers fire when `advance` passes them. */
function fakeClock(): PacerClock & { advance(ms: number): void } {
  let t = 1000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 1;
  return {
    now: () => t,
    setTimeout(fn, ms) {
      const id = next++;
      timers.push({ at: t + ms, fn, id });
      return id;
    },
    clearTimeout(h) {
      timers = timers.filter((x) => x.id !== h);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((x) => x !== due);
        t = due.at;
        due.fn();
      }
      t = end;
    },
  };
}

function fakeFlow(): TtyFlow & { log: string[] } {
  const log: string[] = [];
  return { log, stop: () => log.push("stop"), resume: () => log.push("resume"), close: () => log.push("close") };
}

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (frames: Uint8Array[]) => frames.map((f) => new TextDecoder().decode(f));

describe("OutputPacer", () => {
  test("the first chunk after a quiet moment goes out at once; a burst is joined into one frame", () => {
    const clock = fakeClock();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.data(bytes("a"));
    expect(text(frames)).toEqual(["a"]); // keystroke echo: no delay
    p.data(bytes("b"));
    p.data(bytes("c"));
    expect(frames.length).toBe(1);
    clock.advance(COALESCE_MS);
    expect(text(frames)).toEqual(["a", "bc"]);
    clock.advance(50);
    p.data(bytes("d"));
    expect(text(frames)).toEqual(["a", "bc", "d"]);
  });

  test("a redraw that comes in full reads is one frame, with the cursor that follows it", () => {
    const clock = fakeClock();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.data(new Uint8Array(FULL_READ).fill(65));
    p.data(new Uint8Array(FULL_READ).fill(66));
    p.data(bytes("end"));
    p.data(bytes("cursor"));
    expect(frames.length).toBe(0);
    clock.advance(SETTLE_MS);
    expect(frames.map((f) => f.length)).toEqual([2 * FULL_READ + 9]);
    // What comes right after is joined as ever, and a key after a quiet moment is not held.
    p.data(bytes("x"));
    expect(frames.length).toBe(1);
    clock.advance(COALESCE_MS);
    expect(frames.length).toBe(2);
    clock.advance(50);
    p.data(bytes("y"));
    expect(frames.length).toBe(3);
    // A redraw that fits into one read.
    clock.advance(50);
    p.data(new Uint8Array(REDRAW).fill(67));
    p.data(bytes("cursor"));
    clock.advance(SETTLE_MS);
    expect(frames.map((f) => f.length).slice(3)).toEqual([REDRAW + 6]);
  });

  test("output that ends with a full read does not wait for more than COALESCE_MS", () => {
    const clock = fakeClock();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.data(new Uint8Array(FULL_READ).fill(65));
    clock.advance(COALESCE_MS);
    expect(frames.map((f) => f.length)).toEqual([FULL_READ]);
    clock.advance(50);
    p.data(new Uint8Array(FULL_READ).fill(66));
    p.close();
    expect(frames.length).toBe(2);
  });

  test("a large backlog is sent without waiting; buffered chunks are copies", () => {
    const clock = fakeClock();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.data(bytes("x"));
    const reused = new Uint8Array(MAX_FRAME / 2).fill(65);
    p.data(reused);
    reused.fill(66); // the reader reuses its buffer
    p.data(new Uint8Array(MAX_FRAME / 2).fill(67));
    expect(frames.length).toBe(2);
    expect(frames[1]?.length).toBe(MAX_FRAME);
    expect(frames[1]?.[0]).toBe(65);
  });

  test("a flood suspends the tty for one frame at a time; typing resumes it at once", () => {
    const clock = fakeClock();
    const flow = fakeFlow();
    const p = new OutputPacer(() => {}, clock);
    p.setFlow(flow);
    for (let i = 0; i < FLOOD_CHUNKS; i++) p.data(bytes("."));
    expect(flow.log).toEqual([]);
    p.data(bytes("."));
    expect(flow.log).toEqual(["stop"]);
    p.data(bytes(".")); // already suspended: no second stop
    clock.advance(STOP_MS);
    expect(flow.log).toEqual(["stop", "resume"]);
    for (let i = 0; i <= FLOOD_CHUNKS; i++) p.data(bytes("."));
    expect(flow.log).toEqual(["stop", "resume", "stop"]);
    p.noteInput();
    expect(flow.log).toEqual(["stop", "resume", "stop", "resume"]);
    expect(p.stops).toBe(2);
  });

  test("held: the tty stays suspended whatever the timer or typing say; what was read before still goes out", () => {
    const clock = fakeClock();
    const flow = fakeFlow();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.setFlow(flow);
    for (let i = 0; i <= FLOOD_CHUNKS; i++) p.data(bytes(String(i % 10)));
    p.hold(true); // in the middle of a flood's pause
    p.hold(true);
    clock.advance(STOP_MS * 10);
    p.noteInput();
    p.data(bytes("!"));
    clock.advance(COALESCE_MS);
    expect(flow.log).not.toContain("resume");
    expect(text(frames).join("")).toBe(`${Array.from({ length: FLOOD_CHUNKS + 1 }, (_, i) => i % 10).join("")}!`);
    p.hold(false);
    expect(flow.log.at(-1)).toBe("resume");
    const calls = flow.log.length;
    clock.advance(STOP_MS * 10);
    expect(flow.log).toHaveLength(calls);
  });

  test("held before the tty is known: suspended as soon as it is; close releases it", () => {
    const flow = fakeFlow();
    const p = new OutputPacer(() => {}, fakeClock());
    p.hold(true);
    p.setFlow(flow);
    expect(flow.log).toEqual(["stop"]);
    p.close();
    expect(flow.log).toEqual(["stop", "resume", "close"]);
    p.hold(false);
    p.hold(true);
    expect(flow.log).toEqual(["stop", "resume", "close"]);
  });

  test("ordinary output never suspends the tty", () => {
    const clock = fakeClock();
    const flow = fakeFlow();
    const p = new OutputPacer(() => {}, clock);
    p.setFlow(flow);
    for (let i = 0; i < 200; i++) {
      p.data(bytes("a screen update"));
      clock.advance(5);
    }
    expect(flow.log).toEqual([]);
  });

  test("close sends what is pending, lifts a suspension and sends nothing after", () => {
    const clock = fakeClock();
    const flow = fakeFlow();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    p.setFlow(flow);
    for (let i = 0; i <= FLOOD_CHUNKS; i++) p.data(bytes(String(i % 10)));
    p.close();
    expect(flow.log).toEqual(["stop", "resume", "close"]);
    expect(text(frames).join("").length).toBe(FLOOD_CHUNKS + 1);
    p.data(bytes("late"));
    clock.advance(100);
    expect(text(frames).join("")).not.toContain("late");
    const later = fakeFlow();
    p.setFlow(later);
    expect(later.log).toEqual(["close"]);
  });

  test("without flow control only coalescing applies", () => {
    const clock = fakeClock();
    const frames: Uint8Array[] = [];
    const p = new OutputPacer((f) => frames.push(f), clock);
    for (let i = 0; i < 100; i++) p.data(bytes("."));
    clock.advance(COALESCE_MS);
    expect(frames.length).toBe(2);
    expect(p.stops).toBe(0);
  });

  test("ttyFlow refuses anything but a tty device path", () => {
    expect(ttyFlow("/etc/passwd")).toBeUndefined();
    expect(ttyFlow("/dev/ttys0; rm")).toBeUndefined();
  });
});
