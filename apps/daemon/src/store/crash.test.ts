import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { tempDir } from "../testing";
import { createStore } from "./index";

/** Reads child stdout until at least `min` committed indices were reported; returns the highest. */
async function waitForCommits(stdout: ReadableStream<Uint8Array>, min: number): Promise<number> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let last = -1;
  while (last < min) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) if (line !== "") last = Number(line);
  }
  reader.releaseLock();
  return last;
}

test("every reported commit survives SIGKILL mid-write; the file stays consistent", async () => {
  const path = join(tempDir("crash-"), "ccx.db");
  const child = Bun.spawn(["bun", join(import.meta.dir, "crash-child.fixture.ts"), path], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const reported = await waitForCommits(child.stdout, 200);
  child.kill("SIGKILL");
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  expect(reported).toBeGreaterThanOrEqual(200);

  const raw = new Database(path);
  expect(raw.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
  raw.close();

  const store = createStore({ path, clock: new ManualClock() });
  const threads = store.listThreads();
  // Everything reported as committed is there (the child may have committed a few more before the kill).
  expect(threads.length).toBeGreaterThanOrEqual(reported + 1);
  expect(threads.map((t) => t.id).slice(0, reported + 1)).toEqual(
    Array.from({ length: reported + 1 }, (_, i) => `thr_${String(i).padStart(8, "0")}`),
  );
  // createThreadWithSession is atomic: never a thread without its session or vice versa.
  for (const t of threads) {
    expect(t.sessionIds).toHaveLength(1);
    expect(t.activeSessionId).toBe(t.sessionIds[0] as string);
  }
  expect(store.listSessions()).toHaveLength(threads.length);
  store.close();
}, 30_000);
