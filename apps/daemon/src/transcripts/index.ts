/**
 * Transcripts (ADR 0001 D2, D5–D7, D22–D24; SPEC §4.3 as amended by Q1/Q2/Q7/Q16): TranscriptTailer,
 * TranscriptNormalizer, ForkDetector, the pipeline to events/agents/fork threads, and the
 * GET /v1/threads/:id/transcript handler. `createTranscripts` wires everything for daemon.ts.
 */
export type { ForkDetector, TranscriptNormalizer, TranscriptTailer } from "../interfaces";
export { type CreateTranscriptsOptions, createTranscripts, type Transcripts } from "./create";
export {
  FileTail,
  type ParsedEntry,
  type ParsedTranscript,
  parseTranscriptText,
  TranscriptFileCache,
} from "./file";
export { createStoreForkSink, type DetectedFork, type ForkThreadSink, type StoreForkSinkDeps } from "./fork-sink";
export {
  DefaultForkDetector,
  type ForkDetectorDeps,
  fileBirthtime,
  forkPoint,
  forkPointIndex,
  overlapParent,
  pickExplicitParent,
  VIA_PREFERENCE,
} from "./lineage";
export {
  DefaultTranscriptNormalizer,
  exitCodeFromSummary,
  MAX_TEXT_CHARS,
  type NormalizedLineEx,
  notificationKey,
  parseTaskNotifications,
  type ToolResultFact,
} from "./normalize";
export { activeChain, decodeCursor, encodeCursor, pageEntries, pageMessages } from "./page";
export {
  CLAUDE_PROJECTS_DIR_ENV,
  classifyTranscriptPath,
  djb2,
  encodeProjectDir,
  predictProjectDir,
  resolveClaudeProjectsDir,
  subagentTranscriptPath,
} from "./paths";
export { APPEND_CHUNK, TranscriptPipeline, type TranscriptPipelineDeps } from "./pipeline";
export { handleTranscriptRequest, parseTranscriptQuery } from "./route";
export {
  type AgentMetaUpdate,
  DefaultTranscriptTailer,
  readAgentMeta,
  type ShellTrailer,
  type TailBatch,
  type TailerOptions,
} from "./tailer";
