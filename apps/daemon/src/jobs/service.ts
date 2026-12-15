/**
 * Jobs (QA 2026-12-15 P1): an operation that may outlive the HTTP request that started it. Removing a project with
 * 195 threads took long enough for the client's connection to close before any answer: the work finished, the
 * receipt was lost. Now the request waits a short moment (`syncMs`, default 1 s); a job that finishes in time is
 * answered as before, anything longer answers 202 `{jobId, job}` and keeps running. Progress and the final receipt
 * (`result` or `error`) are published as `job.updated` and stored in SQLite, kept for 24 h: GET /v1/jobs/:id after a
 * disconnect, or after a daemon restart (a job still running when the daemon stopped is `failed` then).
 */
import type { DeleteProjectResponse, ErrorBody, Job, JobProgress } from "@ccx/protocol";
import { CcxError, toCcxError } from "../errors";
import type { Clock, EventBus, IdProvider } from "../interfaces";

export interface JobStore {
  putJob(job: Job): void;
  getJob(id: string): Job | undefined;
  listJobs(state?: Job["state"]): Job[];
  pruneJobs(before: number): number;
}

export interface JobServiceDeps {
  store: JobStore;
  bus: Pick<EventBus, "publish">;
  clock: Clock;
  ids: Pick<IdProvider, "newId">;
  /** How long a receipt is kept. Default 24 h. */
  retentionMs?: number;
  log?: (message: string, err?: unknown) => void;
}

export const JOB_RETENTION_MS = 24 * 60 * 60_000;
/** How long a request waits for its job before answering 202. */
export const JOB_SYNC_MS = 1_000;

export type ProgressFn = (p: JobProgress) => void;

export interface Started {
  job: Job;
  /** Settles when the job finished: its result, or its error (as CcxError). */
  done: Promise<DeleteProjectResponse>;
}

export class JobService {
  constructor(private readonly deps: JobServiceDeps) {}

  /** At start-up: jobs a previous daemon run left running failed with it; old receipts go. */
  recover(): void {
    const now = this.deps.clock.now();
    for (const job of this.deps.store.listJobs("running")) {
      this.save({
        ...job,
        state: "failed",
        updatedAt: now,
        finishedAt: now,
        error: {
          code: "unavailable",
          message:
            "the ccx service stopped while this ran; what was done before stays done (check the project and its threads)",
        },
      });
    }
    this.prune();
  }

  get(id: string): Job {
    const job = this.deps.store.getJob(id);
    if (!job) throw new CcxError("not_found", `job ${id} not found (receipts are kept for 24 h)`);
    return job;
  }

  /** Run `work` as a job of `kind`; progress through the callback it is given. */
  start(
    kind: Job["kind"],
    meta: { projectId?: string },
    work: (progress: ProgressFn) => Promise<DeleteProjectResponse>,
  ): Started {
    this.prune();
    const now = this.deps.clock.now();
    let job: Job = {
      id: this.deps.ids.newId("job"),
      kind,
      state: "running",
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      createdAt: now,
      updatedAt: now,
      progress: { done: 0, total: 0 },
    };
    this.save(job);
    const progress: ProgressFn = (p) => {
      if (job.state !== "running") return;
      job = { ...job, progress: p, updatedAt: this.deps.clock.now() };
      this.save(job);
    };
    const done = (async () => {
      try {
        const result = await work(progress);
        const at = this.deps.clock.now();
        job = { ...job, state: "succeeded", result, updatedAt: at, finishedAt: at };
        this.save(job);
        return result;
      } catch (err) {
        const e = toCcxError(err);
        const at = this.deps.clock.now();
        const error: ErrorBody = { code: e.code, message: e.message };
        job = { ...job, state: "failed", error, updatedAt: at, finishedAt: at };
        this.save(job);
        throw e;
      }
    })();
    // The request may have stopped waiting: a failure is in the receipt, never an unhandled rejection.
    done.catch(() => {});
    return { job, done };
  }

  private save(job: Job): void {
    try {
      this.deps.store.putJob(job);
    } catch (err) {
      this.deps.log?.(`job ${job.id} could not be stored`, err);
    }
    this.deps.bus.publish("job.updated", { job });
  }

  private prune(): void {
    try {
      this.deps.store.pruneJobs(this.deps.clock.now() - (this.deps.retentionMs ?? JOB_RETENTION_MS));
    } catch (err) {
      this.deps.log?.("old jobs could not be pruned", err);
    }
  }
}

/** Wait for `started` up to `ms`: its result when done in time, undefined when it is still running. */
export async function settleWithin(started: Started, ms: number): Promise<DeleteProjectResponse | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([started.done, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
