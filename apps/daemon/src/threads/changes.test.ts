import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ThreadChanges } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { makeThread, T0 } from "../store/fixtures";
import { tempDir } from "../testing";
import { ThreadChangesReader } from "./changes";

const changes = (folder: string, readAt: number): ThreadChanges => ({
  folder,
  files: [],
  fileCount: 0,
  added: 0,
  removed: 0,
  uncommitted: { files: 0, added: 0, removed: 0 },
  readAt,
});

describe("ThreadChangesReader", () => {
  const setup = () => {
    const clock = new ManualClock(T0);
    const thread = makeThread({ worktreePath: "/w/a" });
    const reads: string[] = [];
    let fail = false;
    const reader = new ThreadChangesReader({
      store: { getThread: (id) => (id === thread.id ? thread : undefined) },
      clock,
      readFolder: async (folder, now) => {
        reads.push(folder);
        if (fail) throw new Error("timed out");
        return changes(folder, now);
      },
    });
    return { clock, thread, reads, reader, failNext: (on: boolean) => (fail = on) };
  };

  test("requests share a read for a few seconds; a status change or a new folder reads again", async () => {
    const { clock, thread, reads, reader } = setup();
    const [a, b] = await Promise.all([reader.read(thread.id), reader.read(thread.id)]);
    expect(a).toEqual({ threadId: thread.id, changes: changes("/w/a", T0) });
    expect(b).toBe(a);
    clock.advance(2000);
    await reader.read(thread.id);
    expect(reads).toHaveLength(1);
    reader.forget(thread.id);
    await reader.read(thread.id);
    clock.advance(3000);
    await reader.read(thread.id);
    thread.worktreePath = "/w/b";
    await reader.read(thread.id);
    expect(reads).toEqual(["/w/a", "/w/a", "/w/a", "/w/b"]);
  });

  test("a failure is not kept; an unknown thread is not found", async () => {
    const { thread, reads, reader, failNext } = setup();
    failNext(true);
    await expect(reader.read(thread.id)).rejects.toThrow("timed out");
    failNext(false);
    expect((await reader.read(thread.id)).changes).toBeDefined();
    expect(reads).toHaveLength(2);
    await expect(reader.read("thr_nope")).rejects.toMatchObject({ code: "not_found" });
  });

  test("a folder outside any repository has no changes", async () => {
    const folder = tempDir("plain-");
    for (const worktreePath of [folder, join(folder, "gone")]) {
      const thread = makeThread({ worktreePath });
      const reader = new ThreadChangesReader({ store: { getThread: () => thread }, clock: new ManualClock(T0) });
      expect(await reader.read(thread.id)).toEqual({ threadId: thread.id });
    }
  });
});
