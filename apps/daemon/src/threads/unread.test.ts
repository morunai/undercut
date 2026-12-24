import { describe, expect, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { InMemoryEventBus } from "../events";
import { createStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import { DaemonThreadService, type ThreadServiceDeps } from "./service";
import { lastLine, unreadAfter } from "./unread";

describe("lastLine", () => {
  test("the last line that says something, without its Markdown marks", () => {
    expect(lastLine("Done.\n\n- [x] **All** `41` tests pass, see [the log](docs/log.md)\n\n---\n")).toBe(
      "All 41 tests pass, see the log",
    );
    expect(lastLine("Which one?\n\n```sh\npnpm test\n```")).toBe("pnpm test");
    expect(lastLine("  \n---\n")).toBe("");
    expect(lastLine("x".repeat(500))).toHaveLength(300);
  });
});

describe("unreadAfter", () => {
  const thread = (over: Partial<Thread> = {}) => makeThread({ id: "thr_a", status: "working", ...over });

  test("working again clears it; a finished turn's status change leaves it", () => {
    expect(unreadAfter(thread({ unread: { at: 1 } }), "working", 9)).toBeNull();
    expect(unreadAfter(thread(), "working", 9)).toBeUndefined();
    expect(unreadAfter(thread({ unread: { at: 1 } }), "idle", 9)).toBeUndefined();
  });

  test("claude stopping by itself is news; the user ending it, or a shell, is not", () => {
    const exit = (lastExit: Thread["lastExit"], over: Partial<Thread> = {}) =>
      unreadAfter(thread({ lastExit, ...over }), "exited", 9);
    expect(exit({ what: "claude", code: 1, at: 8 })).toEqual({ at: 9 });
    expect(exit({ what: "claude", code: 1, at: 8 }, { unmanaged: true })).toBeUndefined();
    expect(exit({ what: "claude", code: 0, at: 8 })).toBeUndefined();
    expect(exit({ what: "claude", code: 1, reason: "prompt_input_exit", at: 8 })).toBeUndefined();
    expect(exit({ what: "shell", code: 1, at: 8 })).toBeUndefined();
    expect(unreadAfter(thread(), "failed", 9)).toEqual({ at: 9 });
  });

  test("a fault signal is a crash; quitting, a shutdown or a take-over is not", () => {
    const exit = (lastExit: Thread["lastExit"]) => unreadAfter(thread({ lastExit }), "exited", 9);
    for (const signal of ["segv", "abrt", "bus", "trap", "11"]) {
      expect(exit({ what: "claude", signal, at: 8 })).toEqual({ at: 9 });
    }
    for (const signal of ["term", "hup", "int", "kill", "15"]) {
      expect(exit({ what: "claude", signal, at: 8 })).toBeUndefined();
    }
    for (const code of [129, 130, 137, 143]) expect(exit({ what: "claude", code, at: 8 })).toBeUndefined();
    expect(exit({ what: "claude", signal: "segv", reason: "other", at: 8 })).toBeUndefined();
    expect(exit({ what: "shell", signal: "segv", at: 8 })).toBeUndefined();
  });
});

test("a finished turn is unread for every app until one shows it, or the thread works again", () => {
  let now = 1000;
  const clock = { now: () => now };
  const store = createStore({ path: ":memory:", clock });
  store.insertProject(makeProject());
  store.insertThread(makeThread({ id: "thr_a", status: "idle" }));
  const bus = new InMemoryEventBus();
  const seen: unknown[] = [];
  bus.subscribe((e) => {
    if (e.type === "thread.updated") seen.push((e.payload as { thread: Thread }).thread.unread ?? null);
  });
  const svc = new DaemonThreadService({ store, bus, clock } as unknown as ThreadServiceDeps);
  const updatedAt = store.getThread("thr_a")?.updatedAt;

  now = 2000;
  svc.turnFinished("thr_a", "Fixed it.\n\nShall I open the PR?", now);
  expect(store.getThread("thr_a")?.unread).toEqual({ at: 2000, text: "Shall I open the PR?" });
  expect(svc.updateThread("thr_a", { read: true }).unread).toBeUndefined();
  expect(store.getThread("thr_a")?.updatedAt).toBe(updatedAt as number);
  // Another app showed it as well: nothing to do, nothing to say.
  svc.updateThread("thr_a", { read: true });
  expect(seen).toEqual([{ at: 2000, text: "Shall I open the PR?" }, null]);

  svc.turnFinished("thr_a", "Done.", now);
  svc.setStatus("thr_a", "working");
  expect(store.getThread("thr_a")?.unread).toBeUndefined();
  expect(seen).toHaveLength(4);

  svc.setStatus("thr_a", "idle");
  svc.turnFinished("thr_a", "Done.", now);
  expect(svc.updateThread("thr_a", { done: true }).unread).toBeUndefined();
  svc.turnFinished("thr_a", "Late.", now);
  expect(store.getThread("thr_a")?.unread).toBeUndefined();
});

test("a turn that an API error ended is unread as failed, once, until the thread works again", () => {
  const clock = { now: () => 1000 };
  const store = createStore({ path: ":memory:", clock });
  store.insertProject(makeProject());
  store.insertThread(makeThread({ id: "thr_a", status: "working" }));
  const bus = new InMemoryEventBus();
  let told = 0;
  bus.subscribe((e) => {
    if (e.type === "thread.updated") told += 1;
  });
  const svc = new DaemonThreadService({ store, bus, clock } as unknown as ThreadServiceDeps);
  const limit = { at: 2000, text: "You've hit your limit · resets 3pm", failed: true };

  svc.turnFinished("thr_a", limit.text, 2000, true);
  svc.setStatus("thr_a", "idle");
  expect(store.getThread("thr_a")?.unread).toEqual(limit);
  // The hook and the transcript tell of the same failure.
  svc.turnFinished("thr_a", "API Error: rate limited", 2400, true);
  expect(store.getThread("thr_a")?.unread).toEqual(limit);
  expect(told).toBe(1);

  svc.setStatus("thr_a", "working");
  expect(store.getThread("thr_a")?.unread).toBeUndefined();
  svc.turnFinished("thr_a", "Done.", 3000);
  expect(store.getThread("thr_a")?.unread).toEqual({ at: 3000, text: "Done." });
});
