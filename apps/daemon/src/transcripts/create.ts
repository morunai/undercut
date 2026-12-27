/**
 * One-call wiring of the transcript track for daemon.ts:
 *
 *   const transcripts = createTranscripts({ store, bus, clock, log, forkSink, unmanaged });
 *   await transcripts.start();            // after recovery
 *   … transcripts.stop() in Daemon.stop()
 *
 * Exposes the TranscriptTailer (page/track/locate), the AgentTracker (for HookIngest), the ForkDetector
 * and the pipeline (interruptSession / recoverAgents / sweep for D21).
 */
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { DefaultAgentTracker } from "../agents/tracker";
import { systemClock } from "../clock";
import type { Clock, EventBus, Store, UnmanagedSessions } from "../interfaces";
import type { ForkThreadSink } from "./fork-sink";
import { DefaultForkDetector, fileBirthtime } from "./lineage";
import { DefaultTranscriptNormalizer } from "./normalize";
import { resolveClaudeProjectsDir } from "./paths";
import { type SessionTitleSink, TranscriptPipeline } from "./pipeline";
import { UuidSearch } from "./search";
import { DefaultTranscriptTailer, type TailerOptions } from "./tailer";

/**
 * How much earlier than a line's timestamp the last write of a file that holds it may appear to be: a clock that was
 * set back in between.
 */
const CLOCK_SLACK_MS = 10 * 60_000;

export interface CreateTranscriptsOptions {
  store: Store;
  bus: Pick<EventBus, "publish">;
  clock?: Clock;
  log?: (message: string, err?: unknown) => void;
  /** Default resolveClaudeProjectsDir(env). */
  projectsDir?: string;
  /** TailerOptions.ownDirs. */
  ownDirs?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  forkSink?: ForkThreadSink;
  unmanaged?: UnmanagedSessions;
  /** Session names read from transcripts (threads/session-title.ts). */
  titles?: SessionTitleSink;
  tailer?: Partial<Omit<TailerOptions, "projectsDir" | "ownDirs" | "store" | "clock" | "normalizer" | "log">>;
  sweepIntervalMs?: number;
  lineageDebounceMs?: number;
  /** D5.2 birth time source (tests inject one; default APFS birthtime). */
  birthtime?: (path: string) => number | undefined;
  /** File that keeps, across runs, which transcripts were searched for which session's first message (search.ts). */
  searchedPath?: string;
}

export interface Transcripts {
  tailer: DefaultTranscriptTailer;
  agents: DefaultAgentTracker;
  forks: DefaultForkDetector;
  pipeline: TranscriptPipeline;
  normalizer: DefaultTranscriptNormalizer;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createTranscripts(opts: CreateTranscriptsOptions): Transcripts {
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? (() => {});
  const projectsDir = opts.projectsDir ?? resolveClaudeProjectsDir(opts.env ?? process.env);
  const normalizer = new DefaultTranscriptNormalizer({ log: (m) => log(m) });
  const tailer = new DefaultTranscriptTailer({
    ...opts.tailer,
    projectsDir,
    ...(opts.ownDirs ? { ownDirs: opts.ownDirs } : {}),
    store: opts.store,
    clock,
    normalizer,
    log,
  });
  const agents = new DefaultAgentTracker({ store: opts.store, bus: opts.bus, clock, log });
  const search = new UuidSearch(opts.searchedPath);
  const forks = new DefaultForkDetector({
    locate: (id) => tailer.locate(id),
    read: (path, sessionId) => tailer.cache.read(path, { sessionId }),
    birthtime: opts.birthtime ?? fileBirthtime,
    mayContain: async (path, uuid, writtenAt) => {
      // Forks copy lines with their timestamps, so a file last written before the line was cannot hold it. In a project
      // folder that is nearly every file.
      if (writtenAt !== undefined) {
        const st = statSync(path, { throwIfNoEntry: false });
        if (!st || st.mtimeMs < writtenAt - CLOCK_SLACK_MS) return false;
      }
      return search.includes(path, uuid);
    },
    candidates: async (childPath) => {
      const seen = new Map<string, string>();
      for (const c of tailer.listProjectSessions(dirname(childPath))) seen.set(c.path, c.sessionId);
      const known = await tailer.locateAll(opts.store.listSessions().map((s) => s.id));
      for (const [id, path] of known) seen.set(path, id);
      return [...seen].map(([path, sessionId]) => ({ sessionId, path }));
    },
  });
  const pipelineDeps: ConstructorParameters<typeof TranscriptPipeline>[0] = {
    tailer,
    store: opts.store,
    bus: opts.bus,
    agents,
    forks,
    clock,
    log,
  };
  if (opts.forkSink) pipelineDeps.forkSink = opts.forkSink;
  if (opts.unmanaged) pipelineDeps.unmanaged = opts.unmanaged;
  if (opts.titles) pipelineDeps.titles = opts.titles;
  if (opts.sweepIntervalMs !== undefined) pipelineDeps.sweepIntervalMs = opts.sweepIntervalMs;
  if (opts.lineageDebounceMs !== undefined) pipelineDeps.lineageDebounceMs = opts.lineageDebounceMs;
  const pipeline = new TranscriptPipeline(pipelineDeps);
  return {
    tailer,
    agents,
    forks,
    pipeline,
    normalizer,
    async start() {
      pipeline.start();
      await tailer.start();
    },
    async stop() {
      pipeline.stop();
      await tailer.stop();
      await search.flush();
    },
  };
}
