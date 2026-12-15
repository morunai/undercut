/**
 * Jobs (QA 2026-12-15 P1): removing a large project must never lose its answer. DELETE /v1/projects/:id answers
 * the receipt when done within the sync window, else 202 {jobId}; the receipt stays retrievable (GET /v1/jobs/:id)
 * after the client went away and after a daemon restart.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { DeleteProjectResponse, Job, JobAccepted } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { type BusEvent, InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import { FakeThreadService } from "../server/fake";
import { type RunningServer, startServer } from "../server/index";
import { createStore } from "../store";
import { tempDir } from "../testing";
import { JobService } from "./service";

const TOKEN = "t".repeat(43);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const receipt = (projectId: string, n: number): DeleteProjectResponse => ({
  projectId,
  repoPath: "/repos/studio",
  keptPaths: [],
  threads: Array.from({ length: n }, (_, i) => ({
    threadId: `thr_${i}`,
    windowKilled: true,
    worktreeRemoved: false,
    branchDeleted: false,
  })),
});

let srv: RunningServer | undefined;
afterEach(() => {
  srv?.stop();
  srv = undefined;
});

describe("JobService", () => {
  test("progress and the receipt are stored and published; a restart fails what was running; 24 h retention", async () => {
    const path = join(tempDir("jobs-"), "ccx.db");
    const clock = new ManualClock(1_000);
    const store = createStore({ path, clock });
    const bus = new InMemoryEventBus({ clock });
    const events: BusEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const jobs = new JobService({ store, bus, clock, ids: createIdProvider() });
    const ok = jobs.start("project.delete", { projectId: "prj_a" }, async (progress) => {
      progress({ done: 1, total: 2, current: "Deleting a" });
      return receipt("prj_a", 2);
    });
    expect(await ok.done).toEqual(receipt("prj_a", 2));
    expect(jobs.get(ok.job.id)).toMatchObject({ state: "succeeded", progress: { done: 1, total: 2 } });
    expect(events.filter((e) => e.type === "job.updated").map((e) => (e.payload as { job: Job }).job.state)).toEqual([
      "running",
      "running",
      "succeeded",
    ]);
    const bad = jobs.start("project.delete", {}, async () => {
      throw new CcxError("conflict", "project gained 1 new thread(s)");
    });
    await expect(bad.done).rejects.toBeInstanceOf(CcxError);
    expect(jobs.get(bad.job.id)).toMatchObject({ state: "failed", error: { code: "conflict" } });
    // Left running when the daemon stopped.
    let release: () => void = () => {};
    const hung = jobs.start("project.delete", {}, () => new Promise((r) => (release = () => r(receipt("x", 0)))));
    store.close();
    const again = createStore({ path, clock });
    const after = new JobService({ store: again, bus, clock, ids: createIdProvider() });
    after.recover();
    expect(after.get(hung.job.id)).toMatchObject({ state: "failed", error: { code: "unavailable" } });
    expect(after.get(ok.job.id).result).toEqual(receipt("prj_a", 2));
    clock.advance(24 * 60 * 60_000 + 1);
    after.recover();
    expect(() => after.get(ok.job.id)).toThrow("not found");
    release();
    again.close();
  });
});

describe("DELETE /v1/projects/:id", () => {
  function serve(remove: (onProgress: (p: { done: number; total: number }) => void) => Promise<DeleteProjectResponse>) {
    const clock = new ManualClock(5_000);
    const bus = new InMemoryEventBus();
    const threads = new FakeThreadService(bus);
    threads.deleteProject = async (projectId, opts) => {
      expect(opts.force).toBe(true);
      expect(projectId).toBe("prj_s");
      return remove((p) => opts.onProgress?.(p));
    };
    const store = createStore({ path: ":memory:", clock });
    const jobs = new JobService({ store, bus, clock, ids: createIdProvider() });
    srv = startServer({ hostnames: ["127.0.0.1"], port: 0, token: TOKEN, bus, threads, jobs, version: "9.9.9" });
    return srv.urls[0] as string;
  }

  test("a quick removal answers its receipt (200), as before", async () => {
    const base = serve(async () => receipt("prj_s", 3));
    const res = await fetch(`${base}/v1/projects/prj_s?force=true`, { method: "DELETE", headers: AUTH });
    expect(res.status).toBe(200);
    expect(((await res.json()) as DeleteProjectResponse).threads).toHaveLength(3);
  });

  test("a long removal answers 202 + jobId; the receipt is there after the client went away", async () => {
    let finish: () => void = () => {};
    const base = serve(
      (progress) =>
        new Promise((resolve) => {
          progress({ done: 40, total: 195 });
          finish = () => resolve(receipt("prj_s", 195));
        }),
    );
    // The client gives up right away (like the QA's dropped connection)...
    const ctl = new AbortController();
    const first = fetch(`${base}/v1/projects/prj_s?force=true`, {
      method: "DELETE",
      headers: AUTH,
      signal: ctl.signal,
    });
    await Bun.sleep(100);
    ctl.abort();
    await first.catch(() => undefined);
    // ...a second client that waits gets 202 within the sync window.
    const started = Date.now();
    const res = await fetch(`${base}/v1/projects/prj_s?force=true`, { method: "DELETE", headers: AUTH });
    expect(res.status).toBe(202);
    expect(Date.now() - started).toBeLessThan(3000);
    const accepted = (await res.json()) as JobAccepted;
    expect(accepted.job).toMatchObject({
      kind: "project.delete",
      state: "running",
      progress: { done: 40, total: 195 },
    });
    finish();
    await Bun.sleep(50);
    const job = (await (await fetch(`${base}/v1/jobs/${accepted.jobId}`, { headers: AUTH })).json()) as Job;
    expect(job.state).toBe("succeeded");
    expect(job.result?.threads).toHaveLength(195);
    expect((await fetch(`${base}/v1/jobs/job_nope`, { headers: AUTH })).status).toBe(404);
  });
});
