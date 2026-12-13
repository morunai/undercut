/**
 * ThreadService callback for auto-detected forks (SPEC §4.3 as amended by Q1/Q2, ADR 0001 D5/D6/D10).
 *
 * The transcript pipeline never writes Thread rows itself; it calls a ForkThreadSink. ThreadService owns
 * the sink in production. `createStoreForkSink` is the reference implementation over Store + EventBus
 * that ThreadService can delegate to (or the integrator can wire directly until it does).
 */
import type { Session, SessionLineageVia, Thread } from "@ccx/protocol";
import type { Clock, EventBus, IdProvider, Store } from "../interfaces";

/** A tailer-discovered session whose D5 parent session belongs to a managed thread. */
export interface DetectedFork {
  sessionId: string;
  transcriptPath: string;
  /** From the jsonl (D2), else the parent thread's worktree. */
  cwd?: string;
  gitBranch?: string;
  /** ai-title / custom-title / agent-name hint. */
  title?: string;
  parentSessionId: string;
  parentThreadId: string;
  /** `fork` (--fork-session from a plain terminal), `branch` (/branch), `background` (TUI /fork, D10). */
  via: Exclude<SessionLineageVia, "clear">;
  /** D5 method that found the parent. */
  method: "derived-from" | "uuid-overlap";
  forkPointMessageUuid?: string;
  forkPointMessageIndex?: number;
  at: number;
}

export interface ForkThreadSink {
  /**
   * Create the fork thread (kind `fork`, parentThreadId, forkPointMessageUuid/Index; `unmanaged` since
   * no ccx window runs it, Q2: "open in tmux" action) and its Session row with the lineage. Return the
   * thread, or undefined to ignore the session.
   */
  forkDetected(info: DetectedFork): Thread | undefined;
  /** D4.5/D6: the fork point of an existing fork thread became known once its file existed. */
  forkPointResolved(threadId: string, point: { uuid: string; index?: number }): void;
}

export interface StoreForkSinkDeps {
  store: Pick<Store, "getThread" | "getSession" | "insertThread" | "upsertSession" | "updateThread" | "transaction">;
  bus: Pick<EventBus, "publish">;
  ids: IdProvider;
  clock: Clock;
}

const TITLE_MAX = 120;

export function createStoreForkSink(deps: StoreForkSinkDeps): ForkThreadSink {
  const { store, bus, ids, clock } = deps;
  return {
    forkDetected(info) {
      const parent = store.getThread(info.parentThreadId);
      if (!parent || store.getSession(info.sessionId)) return undefined;
      const now = clock.now();
      const title = (info.title ?? `${parent.title} (${info.via})`).slice(0, TITLE_MAX);
      const parentCwd = parent.cwd || parent.worktreePath || "";
      const thread: Thread = {
        id: ids.newId("thread"),
        projectId: parent.projectId,
        title,
        kind: "fork",
        parentThreadId: parent.id,
        cwd: info.cwd ?? parentCwd,
        ...(info.cwd !== undefined || parent.worktreePath !== undefined
          ? { worktreePath: info.cwd ?? parent.worktreePath }
          : {}),
        ...(info.gitBranch !== undefined || parent.branch !== undefined
          ? { branch: info.gitBranch ?? parent.branch }
          : {}),
        tmuxWindow: "",
        status: "idle",
        sessionIds: [],
        pinned: false,
        unmanaged: true,
        activeSessionId: info.sessionId,
        createdAt: now,
        updatedAt: now,
      };
      if (info.forkPointMessageUuid) thread.forkPointMessageUuid = info.forkPointMessageUuid;
      if (info.forkPointMessageIndex !== undefined) thread.forkPointMessageIndex = info.forkPointMessageIndex;
      const session: Session = {
        id: info.sessionId,
        threadId: thread.id,
        transcriptPath: info.transcriptPath,
        cwd: info.cwd ?? parentCwd,
        startedAt: info.at,
        source: "unknown",
        parentSessionId: info.parentSessionId,
        parentVia: info.via,
      };
      if (info.forkPointMessageUuid) session.forkPointMessageUuid = info.forkPointMessageUuid;
      const saved = store.transaction(() => {
        store.insertThread(thread);
        store.upsertSession(session);
        return store.updateThread(thread.id, { activeSessionId: info.sessionId });
      });
      bus.publish("thread.created", { thread: saved }, saved.id);
      const savedSession = store.getSession(info.sessionId);
      if (savedSession) bus.publish("session.started", { session: savedSession }, saved.id);
      return saved;
    },
    forkPointResolved(threadId, point) {
      const t = store.getThread(threadId);
      if (!t || t.forkPointMessageUuid === point.uuid) return;
      const updated = store.updateThread(threadId, {
        forkPointMessageUuid: point.uuid,
        forkPointMessageIndex: point.index ?? null,
      });
      bus.publish("thread.updated", { thread: updated }, threadId);
    },
  };
}
