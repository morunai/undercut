import { describe, expect, mock, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { ManualClock } from "../clock";
import type { BusEvent } from "../interfaces";
import { InMemoryEventBus } from "./bus";

const thread = { id: "thr_1" } as Thread;

describe("InMemoryEventBus", () => {
  test("publish assigns monotonic seq and clock ts, returns the typed event", () => {
    const clock = new ManualClock(1000);
    const bus = new InMemoryEventBus({ clock });
    const a = bus.publish("thread.created", { thread }, "thr_1");
    clock.advance(5);
    const b = bus.publish("thread.deleted", { threadId: "thr_1" });
    expect(a).toEqual({ type: "thread.created", seq: 1, ts: 1000, threadId: "thr_1", payload: { thread } });
    expect(b).toEqual({ type: "thread.deleted", seq: 2, ts: 1005, payload: { threadId: "thr_1" } });
    expect("threadId" in b).toBe(false);
    expect(bus.lastSeq).toBe(2);
  });

  test("subscribe receives all events in order; unsubscribe stops delivery", () => {
    const bus = new InMemoryEventBus();
    const seen: number[] = [];
    const off = bus.subscribe((e) => seen.push(e.seq));
    bus.publish("thread.deleted", { threadId: "a" });
    bus.publish("thread.deleted", { threadId: "b" });
    off();
    off();
    bus.publish("thread.deleted", { threadId: "c" });
    expect(seen).toEqual([1, 2]);
  });

  test("on filters by type with a narrowed payload", () => {
    const bus = new InMemoryEventBus();
    const statuses: string[] = [];
    bus.on("thread.status", (e) => statuses.push(`${e.payload.threadId}:${e.payload.status}`));
    bus.publish("thread.deleted", { threadId: "x" });
    bus.publish("thread.status", { threadId: "t", status: "working" }, "t");
    expect(statuses).toEqual(["t:working"]);
  });

  test("a throwing listener does not block others and is reported", () => {
    const onListenerError = mock((_err: unknown, _e: BusEvent) => {});
    const bus = new InMemoryEventBus({ onListenerError });
    const got: number[] = [];
    bus.subscribe(() => {
      throw new Error("boom");
    });
    bus.subscribe((e) => got.push(e.seq));
    bus.publish("thread.deleted", { threadId: "x" });
    expect(got).toEqual([1]);
    expect(onListenerError).toHaveBeenCalledTimes(1);
  });

  test("subscribing during delivery only affects later events", () => {
    const bus = new InMemoryEventBus();
    const late: number[] = [];
    bus.subscribe(() => {
      bus.subscribe((e) => late.push(e.seq));
    });
    bus.publish("thread.deleted", { threadId: "x" });
    expect(late).toEqual([]);
  });

  test("the same function subscribed twice is delivered twice and unsubscribed independently", () => {
    const bus = new InMemoryEventBus();
    const fn = mock(() => {});
    const off1 = bus.subscribe(fn);
    bus.subscribe(fn);
    bus.publish("thread.deleted", { threadId: "x" });
    off1();
    bus.publish("thread.deleted", { threadId: "y" });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  test("since replays the buffer and reports gaps", () => {
    const bus = new InMemoryEventBus({ bufferSize: 3 });
    expect(bus.since(0)).toEqual([]);
    for (const id of ["a", "b", "c", "d", "e"]) bus.publish("thread.deleted", { threadId: id });
    expect(bus.since(5)).toEqual([]);
    expect(bus.since(4)?.map((e) => e.seq)).toEqual([5]);
    expect(bus.since(2)?.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(bus.since(1)).toBeUndefined();
    expect(bus.since(6)).toBeUndefined();
    expect(bus.since(-1)).toBeUndefined();
    expect(bus.since(1.5)).toBeUndefined();
  });
});

test("snapshot events cannot be published (type-level)", () => {
  const typeOnly = (bus: InMemoryEventBus) => {
    // @ts-expect-error snapshots are built per WS connection, never published on the bus
    bus.publish("snapshot", { state: {} });
  };
  expect(typeof typeOnly).toBe("function");
});

describe("nested publication", () => {
  test("an event published by a listener is delivered after the current one: live order = seq = replay", () => {
    const bus = new InMemoryEventBus();
    const live: number[] = [];
    bus.subscribe((e) => {
      if (e.type === "project.deleted")
        bus.publish("lane.removed", { laneId: "lane_0123456789abcdef", projectId: "p" });
    });
    bus.subscribe((e) => live.push(e.seq));
    bus.publish("project.deleted", { projectId: "p" });
    expect(live).toEqual([1, 2]);
    expect((bus.since(0) ?? []).map((e) => e.seq)).toEqual([1, 2]);
  });
});
