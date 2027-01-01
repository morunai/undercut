/**
 * Glue: tailer → events, AgentTracker, ForkDetector, fork threads (data flow in docs/architecture/daemon.md).
 *
 * - `transcript.appended` for every batch of a session that belongs to a thread (chunked). History copied into a
 *   fork is left out but for its end: one empty event with `omitted` says to fetch the newest page.
 * - Agent signals from transcripts (D24: rows are created even when hooks were missed): Agent/Task and
 *   background-Bash tool_use lines, toolUseResult ids, `<task-notification>`s (deduped, D22), meta.json
 *   changes and shell `.output` trailers. Lines older than the session's start are history copied into a
 *   fork and are not replayed as agent signals.
 * - Lineage (D5/D6): re-run (debounced) when a batch carries `derived-from` (it is rewritten several times)
 *   or when a new main file is first read; written to the Session row (`session.updated`).
 * - Discovered sessions (D10, Q2): a fork of a managed thread's session → ForkThreadSink.forkDetected;
 *   anything else → UnmanagedSessions.adopt.
 * - Session names (threads/session-title.ts): the last `custom-title` / `ai-title` of a batch of a thread's main
 *   transcript → SessionTitleSink.sessionTitled.
 * - D21: interruptSession re-reads the transcript for terminal records before interrupting open rows; a
 *   periodic sweep interrupts open rows of sessions whose process is gone (session ended, thread
 *   exited/dormant/failed/deleted).
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Agent, SessionLineageVia, TranscriptMessage } from "@ccx/protocol";
import { folderGate } from "../access";
import { agentKindForTool, OPEN_AGENT_STATUSES } from "../agents/tracker";
import { systemClock } from "../clock";
import { dismissalLifted } from "../hooks/unmanaged";
import type {
  AgentSignal,
  AgentTracker,
  Clock,
  EventBus,
  ForkDetector,
  LineageResult,
  SessionPatch,
  Store,
  UnmanagedSessions,
  Unsubscribe,
} from "../interfaces";
import type { ForkThreadSink } from "./fork-sink";
import { notificationKey } from "./normalize";
import { classifyTranscriptPath, isWorkflowAgentPath } from "./paths";
import {
  type AgentMetaUpdate,
  type DefaultTranscriptTailer,
  readAgentMeta,
  type ShellTrailer,
  type TailBatch,
} from "./tailer";

/** Messages per `transcript.appended` event. */
export const APPEND_CHUNK = 500;
/** How much of the history copied into a fork is still streamed, for apps that do not know `omitted`. */
export const COPIED_TAIL = 50;
/** Lines this much older than Session.startedAt are copied history (forks keep original timestamps). */
export const COPIED_HISTORY_SLACK_MS = 5_000;

export type PipelineStore = Pick<
  Store,
  "getSession" | "getThread" | "updateSession" | "getAgent" | "listAgents" | "listSessions"
> &
  Partial<Pick<Store, "markSessionHasMessages" | "sessionDismissedAt" | "undismissSession">>;

/** Receives session names read from a thread's main transcript (DaemonThreadService.sessionTitled). */
export interface SessionTitleSink {
  sessionTitled(t: {
    threadId: string;
    sessionId: string;
    source: "custom-title" | "ai-title";
    title: string;
    /** A `/rename` command came in the same batch. */
    explicit: boolean;
    /** The file was born after the tailer started (read from its first byte). */
    newFile: boolean;
  }): void;
}

export interface TranscriptPipelineDeps {
  tailer: DefaultTranscriptTailer;
  store: PipelineStore;
  bus: Pick<EventBus, "publish">;
  agents: AgentTracker;
  forks: ForkDetector;
  forkSink?: ForkThreadSink;
  unmanaged?: UnmanagedSessions;
  titles?: SessionTitleSink;
  clock?: Clock;
  log?: (message: string, err?: unknown) => void;
  /** Debounce for lineage re-runs (ms). Default 250. */
  lineageDebounceMs?: number;
  /** How often an agent's last step is told (ms). Default DOING_MS. */
  doingMs?: number;
  /** D21 sweep period (ms); 0 disables. Default 30 s. */
  sweepIntervalMs?: number;
}

const DOING_MS = 2_000;
const DOING_MAX = 100;

/** The last step in these messages, in a few words: the tool and what it was for, else what the agent said. */
export function doingText(messages: TranscriptMessage[]): string | undefined {
  const last = messages.findLast((m) => m.kind === "tool_use" || (m.kind === "assistant_text" && m.text.trim() !== ""));
  if (!last) return undefined;
  let text = "";
  if (last.kind === "assistant_text") text = last.text;
  else if (last.kind === "tool_use") {
    const word = (key: string) => {
      const v = last.input[key];
      return typeof v === "string" && v.trim() !== "" ? v : undefined;
    };
    const file = word("file_path") ?? word("notebook_path");
    const what = word("description") ?? (file ? basename(file) : undefined) ?? word("pattern") ?? word("command");
    text = last.name === "Bash" && what ? what : [last.name, what].filter(Boolean).join(" ");
  }
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > DOING_MAX ? `${line.slice(0, DOING_MAX - 1)}…` : line;
}

/** What one read of a transcript said about the session's name. */
interface ReadTitles {
  custom?: string;
  ai?: string;
  /** A `/rename` command was in it. */
  explicit: boolean;
}

const FORK_VIAS: ReadonlySet<SessionLineageVia> = new Set(["fork", "branch", "background"]);
const GONE_THREAD_STATUSES = new Set(["exited", "dormant", "failed"]);

export class TranscriptPipeline {
  private readonly d: TranscriptPipelineDeps;
  private readonly clock: Clock;
  private readonly log: (message: string, err?: unknown) => void;
  private readonly unsubs: Unsubscribe[] = [];
  private readonly lineageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lineageChecked = new Set<string>();
  private readonly seenNotifications = new Set<string>();
  /** Session names in the parts of a large read so far, by path: the sink sees one read as one. */
  private readonly partTitles = new Map<string, ReadTitles>();
  /** New files whose read so far left out copied history, by path: its last messages, until they are sent. */
  private readonly copiedHistory = new Map<string, TranscriptMessage[]>();
  private sweeper?: ReturnType<typeof setInterval>;
  /** What running subagents did last, until it is told: at most once per DOING_MS and agent. */
  private readonly doing = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
  /** Pending async work (lineage, discovery), awaited by idle(). */
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(deps: TranscriptPipelineDeps) {
    this.d = deps;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => {});
  }

  start(): void {
    const t = this.d.tailer;
    this.unsubs.push(
      t.onTailBatch((b) => this.onBatch(b)),
      t.onNewSession((s) => this.track(this.onDiscovered(s.sessionId, s.path, s.cwd))),
      t.onAgentMeta((m) => this.onMeta(m)),
      t.onShellTrailer((s) => this.onTrailer(s)),
    );
    const every = this.d.sweepIntervalMs ?? 30_000;
    if (every > 0) {
      this.sweeper = setInterval(() => this.track(this.sweep(this.clock.now())), every);
      (this.sweeper as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    for (const u of this.unsubs.splice(0)) u();
    for (const t of this.lineageTimers.values()) clearTimeout(t);
    this.lineageTimers.clear();
    for (const d of this.doing.values()) clearTimeout(d.timer);
    this.doing.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Resolves when scheduled lineage/discovery work has finished (tests). */
  async idle(): Promise<void> {
    for (const [sid, t] of this.lineageTimers) {
      clearTimeout(t);
      this.lineageTimers.delete(sid);
      this.track(this.refreshLineage(sid));
    }
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  // --- batches -----------------------------------------------------------------------------------

  private onBatch(b: TailBatch): void {
    const session = this.d.store.getSession(b.sessionId);
    const thread = session ? this.d.store.getThread(session.threadId) : undefined;
    // A fork's first turn writes the whole conversation it copied, with the old timestamps: clients fetch that as
    // pages. One empty `omitted` event at the end of the read tells them to. Its last messages come first, all that a
    // Mac app from before `omitted` gets to see.
    let live = b.messages;
    if (session && thread && b.newFile) {
      const floor = session.startedAt - COPIED_HISTORY_SLACK_MS;
      live = b.messages.filter((m) => !m.ts || m.ts >= floor);
      if (live.length < b.messages.length) {
        const copied = b.messages.filter((m) => m.ts && m.ts < floor);
        this.copiedHistory.set(b.path, [...(this.copiedHistory.get(b.path) ?? []), ...copied].slice(-COPIED_TAIL));
      }
    }
    const publish = (messages: TranscriptMessage[], omitted?: true) => {
      if (!thread) return;
      const payload: {
        threadId: string;
        sessionId: string;
        agentId?: string;
        omitted?: boolean;
        messages: TranscriptMessage[];
      } = { threadId: thread.id, sessionId: b.sessionId, messages };
      if (b.agentId) payload.agentId = b.agentId;
      if (omitted) payload.omitted = true;
      this.d.bus.publish("transcript.appended", payload, thread.id);
    };
    const tail = this.copiedHistory.get(b.path);
    if (tail?.length && (live.length > 0 || !b.more)) {
      publish(tail);
      this.copiedHistory.set(b.path, []);
    }
    for (let i = 0; i < live.length; i += APPEND_CHUNK) publish(live.slice(i, i + APPEND_CHUNK));
    if (!b.more && this.copiedHistory.delete(b.path)) publish([], true);

    // The first user/assistant message makes the session resumable and forkable (Thread.resumable / canFork).
    if (
      session &&
      thread &&
      !b.agentId &&
      b.messages.some((m) => m.kind === "user" || m.kind === "assistant_text") &&
      this.d.store.markSessionHasMessages?.(session.id)
    ) {
      const updated = this.d.store.getThread(thread.id);
      if (updated) this.d.bus.publish("thread.updated", { thread: updated }, thread.id);
      const s = this.d.store.getSession(session.id);
      if (s) this.d.bus.publish("session.updated", { session: s }, thread.id);
    }

    if (session && thread) {
      const floor = session.startedAt - COPIED_HISTORY_SLACK_MS;
      const fresh = (ts: number | undefined) => ts === undefined || ts === 0 || ts >= floor;
      const now = this.clock.now();
      for (const m of b.messages) {
        if (m.kind !== "tool_use" || !fresh(m.ts) || !agentKindForTool(m.name, m.input)) continue;
        const s: AgentSignal = {
          kind: "tool_use",
          threadId: thread.id,
          sessionId: b.sessionId,
          toolUseId: m.toolUseId,
          toolName: m.name,
          input: m.input,
          at: m.ts || now,
        };
        if (b.agentId) s.parentAgentId = b.agentId;
        this.apply(s);
      }
      for (const r of b.toolResults) {
        if (!fresh(r.ts)) continue;
        if (r.backgroundTaskId && r.backgroundOutputPath) {
          this.d.tailer.watchShellOutput(b.sessionId, r.backgroundTaskId, r.backgroundOutputPath);
        }
        if (!r.agentId && !r.backgroundTaskId && !this.d.store.getAgent(r.toolUseId)) continue;
        const s: Extract<AgentSignal, { kind: "tool_result" }> = {
          kind: "tool_result",
          sessionId: b.sessionId,
          toolUseId: r.toolUseId,
          at: r.ts || now,
        };
        if (r.status) s.status = r.status;
        if (r.agentId) s.agentId = r.agentId;
        if (r.outputFile) s.outputFile = r.outputFile;
        if (r.backgroundTaskId) s.backgroundTaskId = r.backgroundTaskId;
        if (r.backgroundOutputPath) s.backgroundOutputPath = r.backgroundOutputPath;
        if (!b.agentId) s.transcriptPath = b.path;
        this.apply(s);
      }
      for (const n of b.timedNotifications) {
        if (!fresh(n.ts)) continue;
        const key = `${b.sessionId}|${notificationKey(n.notification)}`;
        if (this.seenNotifications.has(key)) continue;
        this.seenNotifications.add(key);
        this.apply({
          kind: "task_notification",
          sessionId: b.sessionId,
          notification: n.notification,
          at: n.ts || now,
        });
      }
    }

    if (b.agentId && session && thread) this.noteDoing(b.sessionId, b.agentId, b.messages);

    if (!b.agentId && session && thread && this.d.titles) this.titles(b, thread.id);

    if (!b.agentId && session) {
      const derived = b.meta.some((m) => m.kind === "derived_from");
      if (derived || !this.lineageChecked.has(b.sessionId)) this.scheduleLineage(b.sessionId);
    }
  }

  private noteDoing(sessionId: string, agentId: string, messages: TranscriptMessage[]): void {
    const text = doingText(messages);
    if (!text) return;
    const waiting = this.doing.get(agentId);
    if (waiting) {
      waiting.text = text;
      return;
    }
    const timer = setTimeout(() => {
      const last = this.doing.get(agentId)?.text ?? text;
      this.doing.delete(agentId);
      this.apply({ kind: "agent_doing", sessionId, agentId, doing: last, at: this.clock.now() });
    }, this.d.doingMs ?? DOING_MS);
    (timer as { unref?: () => void }).unref?.();
    this.doing.set(agentId, { text, timer });
  }

  /** The batch's latest session name (custom-title) and AI title, for the thread's title. */
  private titles(b: TailBatch, threadId: string): void {
    const sink = this.d.titles;
    if (!sink) return;
    const read = this.partTitles.get(b.path) ?? { explicit: false };
    for (const m of b.meta) {
      if (m.kind !== "title") continue;
      if (m.source === "custom-title") read.custom = m.title;
      else if (m.source === "ai-title") read.ai = m.title;
    }
    read.explicit ||= b.messages.some((m) => m.kind === "local_command" && /^\/rename(\s|$)/.test(m.command ?? ""));
    if (b.more) {
      this.partTitles.set(b.path, read);
      return;
    }
    this.partTitles.delete(b.path);
    const { custom, ai, explicit } = read;
    if (custom === undefined && ai === undefined) return;
    const base = { threadId, sessionId: b.sessionId, explicit, newFile: b.newFile };
    try {
      if (ai !== undefined) sink.sessionTitled({ ...base, source: "ai-title", title: ai });
      if (custom !== undefined) sink.sessionTitled({ ...base, source: "custom-title", title: custom });
    } catch (err) {
      this.log("session title not applied", err);
    }
  }

  private onMeta(m: AgentMetaUpdate): void {
    const s: Extract<AgentSignal, { kind: "agent_meta" }> = {
      kind: "agent_meta",
      sessionId: m.sessionId,
      agentId: m.agentId,
      meta: m.meta,
      transcriptPath: m.transcriptPath,
      at: this.clock.now(),
    };
    if (m.parentAgentId) s.parentAgentId = m.parentAgentId;
    this.apply(s);
  }

  private onTrailer(t: ShellTrailer): void {
    const s: Extract<AgentSignal, { kind: "shell_trailer" }> = {
      kind: "shell_trailer",
      sessionId: t.sessionId,
      backgroundTaskId: t.backgroundTaskId,
      killed: t.killed,
      at: this.clock.now(),
    };
    if (t.exitCode !== undefined) s.exitCode = t.exitCode;
    this.apply(s);
  }

  private apply(s: AgentSignal): Agent[] {
    try {
      return this.d.agents.apply(s);
    } catch (err) {
      this.log(`agent signal ${s.kind} failed`, err);
      return [];
    }
  }

  // --- lineage (D5/D6) ---------------------------------------------------------------------------

  private scheduleLineage(sessionId: string): void {
    const prev = this.lineageTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.lineageTimers.delete(sessionId);
      this.track(this.refreshLineage(sessionId));
    }, this.d.lineageDebounceMs ?? 250);
    (t as { unref?: () => void }).unref?.();
    this.lineageTimers.set(sessionId, t);
  }

  /** Detect lineage for a claimed session and write it to the Session row (and the fork point to its thread). */
  async refreshLineage(sessionId: string): Promise<LineageResult | undefined> {
    this.lineageChecked.add(sessionId);
    let res: LineageResult;
    try {
      res = await this.d.forks.detect(sessionId);
    } catch (err) {
      this.log(`lineage of ${sessionId} failed`, err);
      return undefined;
    }
    const session = this.d.store.getSession(sessionId);
    if (!session) return res;
    const patch: SessionPatch = {};
    if (res.parentSessionId && res.parentSessionId !== session.parentSessionId)
      patch.parentSessionId = res.parentSessionId;
    if (res.via && res.via !== session.parentVia) patch.parentVia = res.via;
    if (res.parentSessionId && session.parentCandidates) patch.parentCandidates = null;
    if (!res.parentSessionId && res.candidates && res.candidates.join() !== (session.parentCandidates ?? []).join()) {
      patch.parentCandidates = res.candidates;
    }
    if (res.forkPointMessageUuid && res.forkPointMessageUuid !== session.forkPointMessageUuid) {
      patch.forkPointMessageUuid = res.forkPointMessageUuid;
    }
    // D2: the real path (never SessionStart(resume)'s transcript_path).
    const located = await this.d.tailer.locate(sessionId).catch(() => undefined);
    if (located && located !== session.transcriptPath) patch.transcriptPath = located;
    if (Object.keys(patch).length > 0) {
      const updated = this.d.store.updateSession(sessionId, patch);
      this.d.bus.publish("session.updated", { session: updated }, updated.threadId);
    }
    const thread = this.d.store.getThread(session.threadId);
    if (
      thread &&
      thread.kind === "fork" &&
      // The fork's origin, not where it is nested now (the user may have moved it).
      (thread.forkedFromThreadId ?? thread.parentThreadId) &&
      thread.sessionIds[0] === sessionId &&
      res.forkPointMessageUuid &&
      res.via !== "clear" &&
      thread.forkPointMessageUuid !== res.forkPointMessageUuid &&
      res.parentSessionId &&
      this.d.store.getSession(res.parentSessionId)?.threadId === (thread.forkedFromThreadId ?? thread.parentThreadId)
    ) {
      const point: { uuid: string; index?: number } = { uuid: res.forkPointMessageUuid };
      if (res.forkPointMessageIndex !== undefined) point.index = res.forkPointMessageIndex;
      try {
        this.d.forkSink?.forkPointResolved(thread.id, point);
      } catch (err) {
        this.log(`forkPointResolved(${thread.id}) failed`, err);
      }
    }
    return res;
  }

  // --- discovered sessions (D10, Q2, principle 4) -------------------------------------------------

  private async onDiscovered(sessionId: string, path: string, cwd: string | undefined): Promise<void> {
    if (this.d.store.getSession(sessionId)) return;
    // Deleted by the user: shown again only after new writes (resumed elsewhere), never from old history.
    const activityAt = await lastWrite(path);
    if (!dismissalLifted(this.d.store, sessionId, activityAt)) return;
    let res: LineageResult = { method: "none" };
    try {
      res = await this.d.forks.detect(sessionId);
    } catch (err) {
      this.log(`lineage of discovered ${sessionId} failed`, err);
    }
    const parsed = await this.d.tailer.readSession(sessionId).catch(() => undefined);
    const at = this.clock.now();
    const parentSession = res.parentSessionId ? this.d.store.getSession(res.parentSessionId) : undefined;
    const parentThread = parentSession ? this.d.store.getThread(parentSession.threadId) : undefined;
    if (
      this.d.forkSink &&
      parentThread &&
      !parentThread.unmanaged &&
      res.parentSessionId &&
      res.via &&
      FORK_VIAS.has(res.via) &&
      res.method !== "none"
    ) {
      const info: Parameters<ForkThreadSink["forkDetected"]>[0] = {
        sessionId,
        transcriptPath: path,
        parentSessionId: res.parentSessionId,
        parentThreadId: parentThread.id,
        via: res.via as "fork" | "branch" | "background",
        method: res.method,
        at,
      };
      const c = parsed?.cwd ?? cwd;
      if (c) info.cwd = c;
      if (parsed?.gitBranch) info.gitBranch = parsed.gitBranch;
      if (parsed?.title) info.title = parsed.title;
      if (res.forkPointMessageUuid) info.forkPointMessageUuid = res.forkPointMessageUuid;
      if (res.forkPointMessageIndex !== undefined) info.forkPointMessageIndex = res.forkPointMessageIndex;
      try {
        const thread = this.d.forkSink.forkDetected(info);
        if (thread) {
          this.d.tailer.track(sessionId, { transcriptPath: path, threadId: thread.id });
          await this.refreshLineage(sessionId);
          return;
        }
      } catch (err) {
        this.log(`forkDetected(${sessionId}) failed`, err);
      }
    }
    if (!this.d.unmanaged) return;
    const info: Parameters<UnmanagedSessions["adopt"]>[0] = {
      sessionId,
      cwd: parsed?.cwd ?? cwd ?? "",
      transcriptPath: path,
      at,
      ...(activityAt !== undefined ? { activityAt } : {}),
    };
    if (parsed?.title) info.title = parsed.title;
    try {
      const thread = this.d.unmanaged.adopt(info);
      if (thread) {
        this.d.tailer.track(sessionId, { transcriptPath: path, threadId: thread.id });
        await this.refreshLineage(sessionId);
      }
    } catch (err) {
      this.log(`adopt(${sessionId}) failed`, err);
    }
  }

  // --- D21 ---------------------------------------------------------------------------------------

  /**
   * SessionEnd, pane gone, recovery: apply terminal records found by re-reading the session's jsonl and
   * its subagents' meta.json, then interrupt what is still open. Returns the interrupted rows.
   */
  async interruptSession(sessionId: string, at: number): Promise<Agent[]> {
    const open = this.d.store.listAgents({ sessionId, status: OPEN_AGENT_STATUSES });
    if (open.length === 0) return [];
    await this.reconcileFromTranscript(sessionId).catch((err) => this.log(`re-read of ${sessionId} failed`, err));
    return this.d.agents.interruptOpen({ sessionId }, at);
  }

  /** Recovery (D29.6): interruptSession for every session with open rows. Returns the count interrupted. */
  async recoverAgents(at: number): Promise<number> {
    const sessions = new Set(this.d.store.listAgents({ status: OPEN_AGENT_STATUSES }).map((a) => a.sessionId));
    let n = 0;
    for (const sid of sessions) n += (await this.interruptSession(sid, at)).length;
    return n;
  }

  /** D21 inference: open rows whose session ended or whose thread's process is gone. */
  async sweep(at: number): Promise<Agent[]> {
    const out: Agent[] = await this.closeEndedWorkflowAgents(at);
    const sessions = new Set(this.d.store.listAgents({ status: OPEN_AGENT_STATUSES }).map((a) => a.sessionId));
    for (const sid of sessions) {
      const s = this.d.store.getSession(sid);
      const t = s ? this.d.store.getThread(s.threadId) : undefined;
      const gone = !s || s.endedAt !== undefined || !t || GONE_THREAD_STATUSES.has(t.status);
      if (gone) out.push(...(await this.interruptSession(sid, at)));
    }
    return out;
  }

  /**
   * Open agents of a workflow whose SubagentStop was missed (the daemon was down): the run's journal has a line for
   * each agent's start and result. Nothing else would close them before the whole run ends.
   */
  private async closeEndedWorkflowAgents(at: number): Promise<Agent[]> {
    const runs = new Map<string, Agent[]>();
    for (const a of this.d.store.listAgents({ status: OPEN_AGENT_STATUSES, kind: "subagent" })) {
      if (!a.agentId || !a.transcriptPath || !isWorkflowAgentPath(a.transcriptPath)) continue;
      const dir = dirname(a.transcriptPath);
      runs.set(dir, [...(runs.get(dir) ?? []), a]);
    }
    const out: Agent[] = [];
    for (const [dir, agents] of runs) {
      const ended = endedInJournal(await readFile(join(dir, "journal.jsonl"), "utf8").catch(() => ""));
      for (const a of agents) {
        const agentId = a.agentId as string;
        if (!ended.has(agentId)) continue;
        out.push(
          ...this.apply({
            kind: "subagent_stop",
            sessionId: a.sessionId,
            agentId,
            transcriptPath: a.transcriptPath as string,
            at,
          }),
        );
      }
    }
    return out;
  }

  private async reconcileFromTranscript(sessionId: string): Promise<void> {
    const parsed = await this.d.tailer.readSession(sessionId);
    if (!parsed) return;
    const session = this.d.store.getSession(sessionId);
    const now = this.clock.now();
    for (const r of parsed.toolResults) {
      if (!this.d.store.getAgent(r.toolUseId)) continue;
      const s: Extract<AgentSignal, { kind: "tool_result" }> = {
        kind: "tool_result",
        sessionId,
        toolUseId: r.toolUseId,
        at: r.ts ?? now,
      };
      if (r.status) s.status = r.status;
      if (r.agentId) s.agentId = r.agentId;
      if (r.backgroundTaskId) s.backgroundTaskId = r.backgroundTaskId;
      this.apply(s);
    }
    for (const n of parsed.notifications) {
      if (session && n.ts !== undefined && n.ts < session.startedAt - COPIED_HISTORY_SLACK_MS) continue;
      this.apply({ kind: "task_notification", sessionId, notification: n.notification, at: n.ts ?? now });
    }
    // Subagent meta.json: `finished` / `stoppedByUser` for rows that exist.
    for (const m of this.listMetaFiles(parsed.path, sessionId)) {
      const rows = this.d.store.listAgents({ agentId: m.agentId });
      if (rows.length === 0) continue;
      this.onMeta(m);
    }
  }

  private listMetaFiles(mainPath: string, sessionId: string): AgentMetaUpdate[] {
    const out: AgentMetaUpdate[] = [];
    const root = join(mainPath.slice(0, -".jsonl".length), "subagents");
    let rels: string[] = [];
    try {
      rels = [...new Bun.Glob("**/agent-*.meta.json").scanSync({ cwd: root, onlyFiles: true })];
    } catch {
      return out; // no subagents dir
    }
    for (const rel of rels) {
      const ref = classifyTranscriptPath(this.d.tailer.projectsDir, join(root, rel));
      if (ref?.kind !== "meta" || ref.sessionId !== sessionId) continue;
      const m = readAgentMeta(ref);
      if (m) out.push(m);
    }
    return out;
  }

  private track(p: Promise<unknown>): void {
    const wrapped = p.catch((err) => this.log("transcript pipeline task failed", err));
    this.inflight.add(wrapped);
    void wrapped.finally(() => this.inflight.delete(wrapped));
  }
}

/** The transcript's last write (mtime), without blocking the loop; undefined when unknown. */
async function lastWrite(path: string): Promise<number | undefined> {
  if (!folderGate().mayTouch(path)) return undefined;
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Agents of a workflow run whose last line in its `journal.jsonl` is not their start. */
export function endedInJournal(journal: string): Set<string> {
  const ended = new Set<string>();
  for (const line of journal.split("\n")) {
    // Results can be long; the last line may be half written.
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const { type, agentId } = entry as { type?: unknown; agentId?: unknown };
    if (typeof agentId !== "string") continue;
    if (type === "started") ended.delete(agentId);
    else ended.add(agentId);
  }
  return ended;
}
