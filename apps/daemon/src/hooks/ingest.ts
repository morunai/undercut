/**
 * Hook ingest (SPEC §4.2 as amended by ADR 0001 §3.4, Q2–Q8, S2, S9, S10 and ADR 0002 D14/D21).
 *
 * Thread mapping (D8): CCX_THREAD_ID, else the thread the session is already bound to, else TMUX_PANE,
 * else the claude PID seen earlier. No match → unmanaged thread (principle 4), except PermissionRequest,
 * which answers `{}` at once and creates no record (Q6).
 *
 * Session binding (0002 D14 + S9): a session bound to thread A that shows up with CCX_THREAD_ID = B is
 * moved to B on SessionStart(resume) (the user resumed it in another window) or when A is an unmanaged
 * thread (env binding beats a guess); both are audited. Any other disagreeing event is rejected (409)
 * and audited.
 *
 * Status (§3.4 table, Q4, Q8): UserPromptSubmit → working; PermissionRequest → needs_input; Notification
 * permission_prompt → needs_input (backup, push only when no card is pending); Notification elicitation_dialog
 * → needs_input when no card is pending; PreToolUse / PostToolUse /
 * a decision / a hook disconnect leave needs_input once nothing is pending; Stop and idle_prompt → idle (a Stop
 * after a prompt sent mid-turn only once the screen agrees: a queued prompt's turn begins without a hook);
 * /compact: PreCompact → working, PostCompact → idle;
 * SessionEnd (not /clear, not /branch) → exited. `done` is never derived and is not overwritten by the
 * passive idle/exited transitions (it is by new activity: working, needs_input).
 *
 * Only PermissionRequest blocks (long-poll through the broker); every other event returns at once. Stop
 * exports run in the background (`whenIdle()` awaits them).
 */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type {
  EventPayload,
  HookEventName,
  HookIngestRequest,
  HookIngestResponse,
  Session,
  SessionLineageVia,
  SessionSource,
  Thread,
  ThreadStatus,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type {
  AgentSignal,
  AgentTracker,
  Clock,
  EventBus,
  HookContext,
  HookIngest,
  IdProvider,
  Store,
  ThreadService,
  TranscriptTailer,
  UnmanagedSessions,
} from "../interfaces";
import type { LaneHookInput } from "../lanes/tracker";
import type { AuditLog } from "../permissions/audit";
import type { HookPermissionBroker } from "../permissions/broker";
import { inputDigest } from "../permissions/digest";
import { firePush, noopPusher, type Pusher } from "../permissions/push";
import { DEFAULT_AGENT } from "../store/rows";
import { singleLine } from "../text";
import { withoutPasteTags } from "../transcripts/normalize";
import { createHookAgentTracker, signalsForHook } from "./agents";
import { createStopExporter, type StopExporter } from "./exports";
import { LiveText } from "./live-text";
import {
  idOf,
  isHookEventName,
  isPlainObject,
  isSyntheticPrompt,
  obj,
  type Payload,
  pathOf,
  SESSION_ID_RE,
  sessionIdOf,
  str,
  TMUX_PANE_RE,
} from "./payload";
import { DEFAULT_HOOK_RATE_LIMIT, type RateLimitOptions, TokenBucketLimiter } from "./ratelimit";
import { StatuslineRelay } from "./statusline-relay";
import { createUnmanagedSessions, unmanagedTitle } from "./unmanaged";

export interface HookIngestServiceDeps {
  store: Store;
  bus: EventBus;
  threads: Pick<ThreadService, "setStatus" | "sessionStarted" | "promptSubmitted">;
  clock: Clock;
  ids: IdProvider;
  /** `$CCX_HOME/exports` (Config.exportsDir): Stop export fallback (0002 D21). */
  exportsDir: string;
  /** Absent → PermissionRequest answers `{}` (no decision) at once. */
  permissions?: HookPermissionBroker;
  /** A request answered with yes at once, without a card: the user's setting (threads/claude-settings.ts). */
  allowsUnasked?: (
    thread: Thread,
    request: { toolName: string; toolInput: Payload; permissionMode?: string; cwd?: string },
  ) => boolean;
  /** Default: HookAgentTracker over the store (agents/ DefaultAgentTracker is the intended production one). */
  agents?: AgentTracker;
  /** Hook payload → agent signals. Default: signalsForHook (./agents.ts); agents/ has agentSignalsFromHook. */
  agentSignals?: (
    event: HookEventName,
    payload: Payload,
    ctx: { threadId: string; sessionId: string; at: number },
  ) => AgentSignal[];
  /**
   * D21 on SessionEnd. Default: agents.interruptOpen({ sessionId }). The transcript pipeline may pass a
   * version that re-reads the jsonl for terminal notifications first.
   */
  interruptSession?: (sessionId: string, threadId: string, at: number) => void;
  /** Default: StoreUnmanagedSessions. */
  unmanaged?: UnmanagedSessions;
  /** Default: createStopExporter({ fallbackDir: exportsDir }). */
  exporter?: StopExporter;
  audit?: AuditLog;
  pusher?: Pusher;
  /** D2: real transcript paths are handed to the tailer as soon as a hook reports one. */
  tailer?: Pick<TranscriptTailer, "track">;
  /** Per thread (or per unmanaged session) token bucket; false disables. */
  rateLimit?: RateLimitOptions | false;
  /** ADR 0003: lane observation (LaneTracker.observeHook): hook cwd + Bash `worktree` commands. */
  lanes?: { observeHook(input: LaneHookInput): void };
  /** Branch tracking (threads/branch-tracker.ts): PostToolUse Bash commands that may switch or rename the branch. */
  branches?: { observeHook(input: { threadId: string; toolName?: string; command?: string }): void };
  /** Every hook that names its claude pid (X-Ccx-Claude-Pid) and session: open-elsewhere detection. */
  onClaudePid?: (pid: number, sessionId: string) => void;
  /** A turn finished with an assistant message (Stop): claude reached its backend (prerequisites: signed in). */
  onTurnCompleted?: (threadId: string) => void;
  /** A turn stopped at an API error or a usage limit (StopFailure); `text`: what Claude Code says about it. */
  onTurnFailed?: (threadId: string, text: string, at: number) => void;
  /** Let the screen tell whether Claude goes on after this (NeedsInputWatcher.recheck). False: it cannot. */
  recheckTurn?: (threadId: string, opts: { ended: boolean }) => boolean;
  /** Pending permission cards per thread beyond which PermissionRequest answers `{}`. Default 16. */
  maxPendingPerThread?: number;
  fileExists?: (path: string) => boolean;
  log?: (message: string, err?: unknown) => void;
}

const SOURCES: readonly SessionSource[] = ["startup", "resume", "clear", "compact", "fork"];
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PERMISSION_MODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const BIG = 2 * 1024 * 1024;
const MAX_PIDS = 1024;
/** How long a SessionEnd(reason=resume) is taken as the parent of the next unknown fork id (/branch). */
const BRANCH_WINDOW_MS = 60_000;

export class DaemonHookIngest implements HookIngest {
  private readonly limiter: TokenBucketLimiter | undefined;
  private readonly agents: AgentTracker;
  private readonly unmanaged: UnmanagedSessions;
  private readonly exporter: StopExporter;
  private readonly pusher: Pusher;
  private readonly exists: (path: string) => boolean;
  private readonly maxPending: number;
  /** D8 PID fallback: claude PID → thread id (learned from earlier events of that process). */
  private readonly pidThreads = new Map<number, string>();
  /** Q2: last SessionEnd(reason=resume) per thread, the parent of the next unknown-id SessionStart(fork). */
  private readonly branchEnds = new Map<string, { sessionId: string; at: number }>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly statuslines: StatuslineRelay;
  private readonly liveText: LiveText;
  /** Threads that got a prompt while they worked, since their last Stop. */
  private readonly midTurn = new Set<string>();

  constructor(private readonly deps: HookIngestServiceDeps) {
    const rl = deps.rateLimit === undefined ? DEFAULT_HOOK_RATE_LIMIT : deps.rateLimit;
    this.limiter = rl === false ? undefined : new TokenBucketLimiter(rl, deps.clock);
    this.agents = deps.agents ?? createHookAgentTracker({ store: deps.store, bus: deps.bus, clock: deps.clock });
    this.unmanaged =
      deps.unmanaged ?? createUnmanagedSessions({ store: deps.store, bus: deps.bus, ids: deps.ids, clock: deps.clock });
    this.exporter =
      deps.exporter ?? createStopExporter({ fallbackDir: deps.exportsDir, ...(deps.log ? { log: deps.log } : {}) });
    this.pusher = deps.pusher ?? noopPusher;
    this.statuslines = new StatuslineRelay(deps);
    this.liveText = new LiveText(deps.bus);
    this.exists = deps.fileExists ?? existsSync;
    this.maxPending = deps.maxPendingPerThread ?? 16;
    // A prompt may have been queued before this daemon started, or while none ran.
    for (const t of deps.store.listThreads({ status: ["working"] })) this.midTurn.add(t.id);
  }

  async ingest(req: HookIngestRequest, ctx?: HookContext): Promise<HookIngestResponse> {
    const event = req.hookEvent as string;
    if (!isHookEventName(event)) throw new CcxError("not_found", `unknown hook ${event}`);
    const p = req.payload;
    if (!isPlainObject(p)) throw new CcxError("bad_request", "payload must be a JSON object");
    if (req.threadId !== undefined && !THREAD_ID_RE.test(req.threadId)) {
      throw new CcxError("bad_request", "invalid thread id");
    }
    if (req.tmuxPane !== undefined && !TMUX_PANE_RE.test(req.tmuxPane)) {
      throw new CcxError("bad_request", "invalid tmux pane");
    }
    if (req.claudePid !== undefined && !(Number.isInteger(req.claudePid) && req.claudePid > 1)) {
      throw new CcxError("bad_request", "invalid claude pid");
    }
    const isPermission = event === "PermissionRequest";
    const sid = sessionIdOf(p);
    if (!sid && (event !== "Statusline" || p.session_id !== undefined)) {
      if (isPermission) return { ok: true, hookOutput: {} };
      throw new CcxError("bad_request", "session_id is missing or invalid");
    }
    const now = this.deps.clock.now();

    let thread: Thread | undefined;
    try {
      thread = this.resolve(req, event, sid, p);
    } catch (err) {
      // Fail safe (0002 D15): an unknown thread never blocks Claude Code's own prompt.
      if (isPermission && err instanceof CcxError && err.code === "not_found") return { ok: true, hookOutput: {} };
      throw err;
    }

    // Another agent than the thread's: a Claude that Codex runs in its shell inherits the thread's id, and one that was
    // just replaced may still say goodbye.
    if (thread && (thread.agent ?? DEFAULT_AGENT) !== (ctx?.agent ?? DEFAULT_AGENT))
      return { ok: true, hookOutput: {} };

    if (event === "MessageDisplay") {
      // Claude Code waits for this one, many times in a reply, and it changes nothing about the thread.
      if (thread && !thread.unmanaged && sid && this.deps.store.getSession(sid)?.threadId === thread.id) {
        this.liveText.take(thread.id, sid, p);
      }
      return { ok: true };
    }
    const key = thread ? `t:${thread.id}` : `s:${sid ?? "-"}`;
    // The limit is for processes that call in; what the daemon itself reads of an agent must not get lost.
    if (!ctx?.agent && this.limiter && !this.limiter.take(key))
      throw new CcxError("rate_limited", "too many hook events");

    if (!thread) {
      if (isPermission || !sid) return isPermission ? { ok: true, hookOutput: {} } : { ok: true };
      thread = this.adopt(event, sid, p, now);
      if (!thread) return { ok: true };
    }
    if (req.claudePid !== undefined) {
      this.rememberPid(req.claudePid, thread.id);
      if (sid) this.deps.onClaudePid?.(req.claudePid, sid);
    }
    if (sid && event !== "SessionStart") {
      // S9: an unmanaged guess yields to the CCX_THREAD_ID binding (SessionStart moves in onSessionStart).
      const bound = this.deps.store.getSession(sid);
      if (bound && bound.threadId !== thread.id) this.moveSession(bound, thread, false);
    }
    this.notePermissionMode(thread.id, p);
    if (!thread.unmanaged) this.observeLanes(thread, event, p);

    switch (event) {
      case "SessionStart":
        this.onSessionStart(thread, sid as string, p, now);
        return { ok: true };
      case "PermissionRequest":
        return this.onPermissionRequest(thread, sid as string, p, ctx);
      case "Statusline":
        this.onStatusline(thread, sid, p, now);
        break;
      case "SessionEnd":
        this.onSessionEnd(thread, sid as string, p, now, req.claudePid);
        break;
      case "UserPromptSubmit":
        this.onUserPromptSubmit(thread, sid as string, p, now);
        break;
      case "Notification":
        this.onNotification(thread, p);
        break;
      case "Stop":
        this.liveText.drop(thread.id);
        this.onStop(thread, sid as string, p, now);
        break;
      case "StopFailure":
        this.liveText.drop(thread.id);
        this.onStopFailure(thread, sid as string, p, now);
        break;
      case "PreToolUse":
        this.onPreToolUse(thread, sid as string, p, now);
        break;
      case "PostToolUse":
        this.onPostToolUse(thread, sid as string, p, now);
        break;
      case "SubagentStart":
      case "SubagentStop":
        this.applyAgents(event, thread, sid as string, p, now);
        break;
      case "PreCompact":
      case "PostCompact":
        // Compaction keeps the session id (D9). /compact is no turn (no prompt hook, no Stop); `auto` happens in one.
        if (str(p, "trigger", 32) !== "manual") break;
        if (event === "PreCompact") this.setStatus(thread.id, "working");
        else this.turnEnded(thread.id, true);
        break;
    }
    if (sid) this.trackTranscript(thread.id, sid, p);
    return { ok: true };
  }

  /** Resolves when every background Stop export started so far has finished (tests, shutdown). */
  async whenIdle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  liveReplies(): EventPayload<"transcript.partial">[] {
    // A reply cut off (interrupt, API error, crash) gets no Stop: only a turn still on is writing.
    return this.liveText.whole().filter((p) => {
      const status = this.deps.store.getThread(p.threadId)?.status;
      return status === "working" || status === "needs_input";
    });
  }

  /** Shutdown: samples still held go to the store. */
  close(): void {
    this.statuslines.close();
    this.liveText.close();
  }

  // -- thread resolution (D8, S9) ---------------------------------------------------------------

  private resolve(
    req: HookIngestRequest,
    event: HookEventName,
    sid: string | undefined,
    p: Payload,
  ): Thread | undefined {
    const { store } = this.deps;
    const bound = sid ? store.getSession(sid) : undefined;
    if (req.threadId !== undefined) {
      const thread = store.getThread(req.threadId);
      if (!thread) throw new CcxError("not_found", `thread ${req.threadId} not found`);
      if (bound && bound.threadId !== thread.id) {
        const boundThread = store.getThread(bound.threadId);
        const resume = event === "SessionStart" && str(p, "source", 32) === "resume";
        if (resume || boundThread?.unmanaged) return thread; // moved in onSessionStart / moveSession
        this.deps.audit?.write({
          kind: "hook.rejected",
          actor: { credential: "hook" },
          threadId: thread.id,
          sessionId: sid,
          boundThreadId: bound.threadId,
          hookEvent: event,
          reason: "session bound to another thread",
        });
        throw new CcxError("conflict", `session ${sid} belongs to another thread`);
      }
      return thread;
    }
    if (bound) return store.getThread(bound.threadId);
    if (req.tmuxPane !== undefined) {
      const byPane = store.listThreads({ tmuxPaneId: req.tmuxPane }).find((t) => !t.unmanaged);
      if (byPane) return byPane;
    }
    if (req.claudePid !== undefined) {
      const id = this.pidThreads.get(req.claudePid);
      const byPid = id ? store.getThread(id) : undefined;
      if (byPid) return byPid;
    }
    return undefined;
  }

  private rememberPid(pid: number, threadId: string): void {
    this.pidThreads.delete(pid);
    this.pidThreads.set(pid, threadId);
    while (this.pidThreads.size > MAX_PIDS) {
      const oldest = this.pidThreads.keys().next().value;
      if (oldest === undefined) break;
      this.pidThreads.delete(oldest);
    }
  }

  private adopt(event: HookEventName, sid: string, p: Payload, now: number): Thread | undefined {
    const cwd = pathOf(p, "cwd");
    if (!cwd) return undefined;
    const trusted = !(event === "SessionStart" && str(p, "source", 32) === "resume");
    const transcriptPath = trusted ? this.validTranscript(p, sid) : undefined;
    const title = event === "Statusline" ? str(p, "session_name", 200) : undefined;
    return this.unmanaged.adopt({
      sessionId: sid,
      cwd,
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(title ? { title } : {}),
      at: now,
      // A live claude reporting the session is activity; its SessionEnd (e.g. dying with a deleted thread) is not.
      ...(event !== "SessionEnd" ? { activityAt: now } : {}),
    });
  }

  /**
   * Move a bound session to `to` (S9). The previous thread falls back to its latest remaining session;
   * an unmanaged thread left without sessions disappears (it only ever stood for this session).
   */
  private moveSession(session: Session, to: Thread, viaSessionStart: boolean): void {
    const { store, bus } = this.deps;
    const fromId = session.threadId;
    if (!viaSessionStart) {
      const moved = store.upsertSession({ ...session, threadId: to.id });
      bus.publish("session.updated", { session: moved }, to.id);
      if (!to.activeSessionId) {
        const t = store.updateThread(to.id, { activeSessionId: session.id });
        bus.publish("thread.updated", { thread: t }, t.id);
      }
    }
    this.deps.audit?.write({
      kind: "session.moved",
      actor: { credential: "hook" },
      threadId: to.id,
      sessionId: session.id,
      fromThreadId: fromId,
    });
    const from = store.getThread(fromId);
    if (!from) return;
    const remaining = store.listSessions({ threadId: fromId });
    if (remaining.length === 0 && from.unmanaged) {
      store.deleteThread(fromId);
      bus.publish("thread.deleted", { threadId: fromId }, fromId);
      return;
    }
    if (from.activeSessionId === session.id) {
      const updated = store.updateThread(fromId, { activeSessionId: remaining.at(-1)?.id ?? null });
      bus.publish("thread.updated", { thread: updated }, fromId);
    }
  }

  // -- events -----------------------------------------------------------------------------------

  private onSessionStart(resolved: Thread, sid: string, p: Payload, now: number): void {
    const { store, bus } = this.deps;
    let thread = resolved;
    const rawSource = str(p, "source", 32);
    const source: SessionSource = SOURCES.find((s) => s === rawSource) ?? "unknown";
    const prev = store.getSession(sid);
    const movedFrom = prev && prev.threadId !== thread.id ? prev : undefined;
    // D2: SessionStart(resume).transcript_path points into the cwd's project dir, not the real file.
    const transcriptPath = source === "resume" ? undefined : this.validTranscript(p, sid);
    const cwd = pathOf(p, "cwd");

    if (source === "compact" && prev && !movedFrom) {
      // D9: compaction keeps the session id; it only has to stay the active one.
      if (thread.activeSessionId !== sid) this.deps.threads.sessionStarted({ ...prev, startedAt: now });
      if (transcriptPath) this.trackTranscript(thread.id, sid, p);
      return;
    }

    let parent: { id: string; via: SessionLineageVia } | undefined;
    let branchedFrom: string | undefined;
    if (source === "clear" && thread.activeSessionId && thread.activeSessionId !== sid) {
      parent = { id: thread.activeSessionId, via: "clear" };
    }
    if (source === "fork" && !prev) {
      const waiting =
        thread.pendingSessionId === sid
          ? thread
          : store.listThreads({ pendingSessionId: sid }).find((t) => !t.unmanaged);
      if (waiting) {
        thread = waiting; // D4: app/MCP fork confirmed below
      } else {
        // Q2: TUI /branch switched this window to a new session (SessionEnd(reason=resume) came first).
        const end = this.branchEnds.get(thread.id);
        const old = end && now - end.at <= BRANCH_WINDOW_MS ? end.sessionId : thread.activeSessionId;
        this.branchEnds.delete(thread.id);
        if (old && old !== sid) {
          parent = { id: old, via: "branch" };
          branchedFrom = old;
        }
      }
    }

    const session: Session = {
      id: sid,
      threadId: thread.id,
      transcriptPath: transcriptPath ?? prev?.transcriptPath ?? "",
      cwd: cwd ?? prev?.cwd ?? "",
      startedAt: now,
      source: prev && prev.source !== "unknown" ? prev.source : source,
      ...(parent ? { parentSessionId: parent.id, parentVia: parent.via } : {}),
      ...(thread.agent ? { agent: thread.agent } : {}),
    };
    let updated = this.deps.threads.sessionStarted(session);
    if (movedFrom) this.moveSession(movedFrom, thread, true);
    if (branchedFrom) this.splitBranch(updated, branchedFrom, now);

    // A fresh claude is at its input prompt: confirmations and leftovers from the previous process clear.
    updated = store.getThread(thread.id) ?? updated;
    const patch: Parameters<Store["updateThread"]>[1] = {};
    if (updated.pendingSessionId === sid) patch.pendingSessionId = null; // D4 confirmed
    if (updated.awaitingTrust) patch.awaitingTrust = false; // D30: nothing runs before trust
    if (updated.exitCode !== undefined) patch.exitCode = null;
    if (updated.kind === "terminal" && !updated.claudeRunning) patch.claudeRunning = true;
    // claude runs again: what ended before is history (a terminal's shell exit cannot be: the shell runs it).
    if (updated.lastExit) patch.lastExit = null;
    // Resumable: a resumed session has a transcript by definition (claude resumes nothing else); otherwise the file
    // Claude Code reports exists only once the conversation has a message (D2). Later ones: transcripts/pipeline.ts.
    if (source === "resume" || (session.transcriptPath && this.exists(session.transcriptPath))) {
      store.markSessionHasMessages(sid);
    }
    if (Object.keys(patch).length > 0) {
      updated = store.updateThread(thread.id, patch);
      bus.publish("thread.updated", { thread: updated }, thread.id);
    }
    this.setStatus(thread.id, "idle");
    this.deps.tailer?.track(sid, {
      threadId: thread.id,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.transcriptPath ? { transcriptPath: session.transcriptPath } : {}),
    });
  }

  /**
   * Q2 (TUI /branch): the window's thread follows the new session; the old session becomes a closed
   * (`exited`) sibling fork node so the tree keeps it (it can be reopened with `--resume`).
   */
  private splitBranch(thread: Thread, oldSessionId: string, now: number): void {
    const { store, bus } = this.deps;
    const old = store.getSession(oldSessionId);
    if (!old || old.threadId !== thread.id) return;
    const id = this.deps.ids.newId("thread");
    const sibling = store.transaction(() => {
      store.insertThread({
        id,
        projectId: thread.projectId,
        title: singleLine(`${thread.title} (before ${thread.agent ? "/fork" : "/branch"})`).slice(0, 200),
        kind: "fork",
        ...(thread.parentThreadId ? { parentThreadId: thread.parentThreadId } : {}),
        ...(thread.cwd ? { cwd: thread.cwd } : {}),
        ...(thread.worktreePath !== undefined ? { worktreePath: thread.worktreePath } : {}),
        ...(thread.branch !== undefined ? { branch: thread.branch } : {}),
        tmuxWindow: thread.unmanaged ? "" : id,
        status: "exited",
        sessionIds: [],
        pinned: false,
        ...(thread.unmanaged ? { unmanaged: true } : {}),
        ...(thread.agent ? { agent: thread.agent } : {}),
        createdAt: now,
        updatedAt: now,
      });
      store.upsertSession({ ...old, threadId: id });
      return store.updateThread(id, { activeSessionId: oldSessionId });
    });
    bus.publish("thread.created", { thread: sibling }, sibling.id);
    const moved = store.getSession(oldSessionId);
    if (moved) bus.publish("session.updated", { session: moved }, sibling.id);
    const t = store.getThread(thread.id);
    if (t) bus.publish("thread.updated", { thread: t }, t.id);
  }

  private onPermissionRequest(
    thread: Thread,
    sid: string,
    p: Payload,
    ctx: HookContext | undefined,
  ): Promise<HookIngestResponse> | HookIngestResponse {
    const broker = this.deps.permissions;
    // Q6: unmanaged sessions get no card; without a broker nobody could answer.
    if (thread.unmanaged || !broker) {
      this.setStatus(thread.id, "needs_input");
      return { ok: true, hookOutput: {} };
    }
    const toolName = str(p, "tool_name", 256);
    const toolInput = obj(p, "tool_input");
    if (!toolName || !toolInput) throw new CcxError("bad_request", "PermissionRequest needs tool_name and tool_input");
    const permissionMode = str(p, "permission_mode", 64);
    const cwd = pathOf(p, "cwd");
    const request = { toolName, toolInput, ...(permissionMode ? { permissionMode } : {}), ...(cwd ? { cwd } : {}) };
    if (this.deps.allowsUnasked?.(thread, request)) {
      this.deps.log?.(`thread ${thread.id}: ${toolName} allowed without asking (skip the last safety checks)`);
      const decision = { behavior: "allow" as const };
      return { ok: true, hookOutput: { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } } };
    }
    if (broker.pendingCount(thread.id) >= this.maxPending) {
      this.deps.log?.(`thread ${thread.id}: too many pending permission requests; leaving it to the TUI`);
      this.setStatus(thread.id, "needs_input");
      return { ok: true, hookOutput: {} };
    }
    const agentId = idOf(p, "agent_id");
    const record = broker.create({
      threadId: thread.id,
      sessionId: sid,
      toolName,
      toolInput,
      ...(permissionMode ? { permissionMode } : {}),
      ...(agentId ? { agentId } : {}),
      ...(ctx?.expiryMs !== undefined ? { expiryMs: ctx.expiryMs } : {}),
    });
    return broker
      .awaitOutcome(record.id, ctx?.signal)
      .then((outcome) => ({ ok: true, permissionId: record.id, hookOutput: outcome.output }));
  }

  private onSessionEnd(thread: Thread, sid: string, p: Payload, now: number, pid: number | undefined): void {
    const { store, bus } = this.deps;
    const reason = str(p, "reason", 64);
    const session = store.getSession(sid);
    if (session && session.threadId === thread.id) {
      const updated = store.updateSession(sid, { endedAt: now, endReason: reason ?? null });
      bus.publish("session.updated", { session: updated }, thread.id);
    }
    if (reason === "resume") this.branchEnds.set(thread.id, { sessionId: sid, at: now });
    this.deps.permissions?.cancelForSession(sid, "session_ended");
    try {
      if (this.deps.interruptSession) this.deps.interruptSession(sid, thread.id, now);
      else this.agents.interruptOpen({ sessionId: sid }, now); // D21
    } catch (err) {
      this.deps.log?.("interrupting agents failed", err);
    }
    this.liveText.drop(thread.id);
    // /clear and /branch end the session but not the claude process.
    if (reason === "clear" || reason === "resume") return;
    const current = store.getThread(thread.id);
    if (current && (!current.activeSessionId || current.activeSessionId === sid)) {
      // What ended: claude (a terminal tab's shell stays). The pane monitor adds the exit code if the pane dies.
      // Its status note ends with it.
      const ended = store.updateThread(thread.id, {
        lastExit: { what: "claude", at: now, ...(reason ? { reason } : {}) },
        statusNote: null,
      });
      bus.publish("thread.updated", { thread: ended }, thread.id);
      if (current.kind === "terminal") {
        // A terminal tab: claude ended but the shell is still there.
        if (current.claudeRunning) {
          const updated = store.updateThread(thread.id, { claudeRunning: false });
          bus.publish("thread.updated", { thread: updated }, thread.id);
        }
        this.setStatus(thread.id, "idle");
      } else this.setStatus(thread.id, "exited");
    }
    if (pid !== undefined) this.pidThreads.delete(pid);
  }

  private onUserPromptSubmit(thread: Thread, sid: string, p: Payload, now: number): void {
    const prompt = str(p, "prompt", BIG);
    if (isSyntheticPrompt(prompt)) {
      // Enqueued by Claude Code (background completion, subagent hand-back), possibly while a permission
      // dialog is open: it answers nothing. It starts a new turn only when the thread was idle.
      const current = this.deps.store.getThread(thread.id);
      if (current?.status === "idle") this.setStatus(thread.id, "working");
    } else {
      // D16: a real prompt means any open card of the main agent was answered in the terminal.
      this.deps.permissions?.cancelForSession(sid, "answered_in_terminal", { agentId: null });
      if (this.deps.store.getThread(thread.id)?.status === "working") this.midTurn.add(thread.id);
      else {
        this.midTurn.delete(thread.id);
        // A reply cut off in the turn before got no Stop: it is not the one being written now.
        this.liveText.drop(thread.id);
      }
      this.setStatus(thread.id, "working");
      // The first prompt titles a thread that still has its placeholder ("New thread", "Terminal").
      if (prompt && !thread.unmanaged && !p.agent_id)
        this.deps.threads.promptSubmitted?.(thread.id, withoutPasteTags(prompt));
    }
    this.applyAgents("UserPromptSubmit", thread, sid, p, now);
  }

  private onNotification(thread: Thread, p: Payload): void {
    const type = str(p, "notification_type", 64);
    const pending = this.deps.permissions?.pendingCount(thread.id) ?? 0;
    const current = this.deps.store.getThread(thread.id) ?? thread;
    if (type === "permission_prompt") {
      // Q4 backup: ~6 s late and without tool details; the PermissionRequest card normally covers it.
      if (current.status !== "exited" && current.status !== "dormant") this.setStatus(thread.id, "needs_input");
      if (pending === 0 && !current.unmanaged) {
        const t = this.deps.store.getThread(thread.id) ?? current;
        firePush(() => this.pusher.needsInput(t, "permission_prompt"), this.deps.log);
      }
    } else if (type === "idle_prompt") {
      // 60 s after Stop, never while a permission prompt is open.
      if ((current.status === "working" || current.status === "needs_input") && pending === 0) {
        this.setStatus(thread.id, "idle");
      }
    } else if (type === "elicitation_dialog") {
      // An MCP server asks for input mid-turn; no other hook tells. NeedsInputWatcher then reads the dialog.
      if ((current.status === "working" || current.status === "needs_input") && pending === 0) {
        this.setStatus(thread.id, "needs_input");
      }
    }
  }

  private onStop(thread: Thread, sid: string, p: Payload, now: number): void {
    this.deps.permissions?.cancelForSession(sid, "answered_in_terminal", { agentId: null });
    this.applyAgents("Stop", thread, sid, p, now);
    // Claude Code runs a queued prompt's hook when it is queued: nothing tells that its turn begins after this Stop.
    this.turnEnded(thread.id, this.midTurn.delete(thread.id));
    const message = str(p, "last_assistant_message", BIG);
    if (message) this.deps.onTurnCompleted?.(thread.id);
    if (message) {
      const current = this.deps.store.getThread(thread.id) ?? thread;
      const job = this.exporter
        .export(current, message, now)
        .catch((err) => this.deps.log?.("stop export failed", err));
      this.background.add(job);
      void job.finally(() => this.background.delete(job));
    }
  }

  /** The turn ended with an API error (a usage limit, an overloaded or unreachable API): no Stop follows. */
  private onStopFailure(thread: Thread, sid: string, p: Payload, now: number): void {
    this.deps.permissions?.cancelForSession(sid, "answered_in_terminal", { agentId: null });
    this.turnEnded(thread.id, this.midTurn.delete(thread.id));
    const error = str(p, "error", 256) ?? "";
    // Not the user's own Esc, should a version of Claude Code report that here.
    if (/abort|interrupt|cancel/i.test(error)) return;
    const text = str(p, "last_assistant_message", BIG) ?? str(p, "error_details", BIG) ?? error.replaceAll("_", " ");
    this.deps.onTurnFailed?.(thread.id, text, now);
  }

  private onPreToolUse(thread: Thread, sid: string, p: Payload, now: number): void {
    const broker = this.deps.permissions;
    const toolName = str(p, "tool_name", 256);
    const toolInput = obj(p, "tool_input");
    if (broker && toolName && toolInput) {
      const digest = inputDigest(toolInput);
      // D16: a later PreToolUse of the same agent means its earlier card was answered in the terminal.
      broker.cancelForSession(sid, "answered_in_terminal", {
        agentId: idOf(p, "agent_id") ?? null,
        except: { toolName, inputDigest: digest },
      });
      const toolUseId = idOf(p, "tool_use_id");
      if (toolUseId) broker.notePreToolUse(sid, toolUseId, toolName, toolInput); // D17
    }
    this.applyAgents("PreToolUse", thread, sid, p, now);
    this.leaveNeedsInput(thread.id);
  }

  /** ADR 0003: lanes learn where sessions work and when they run `git worktree …`. Never fails the hook. */
  private observeLanes(thread: Thread, event: HookEventName, p: Payload): void {
    const lanes = this.deps.lanes;
    if (!lanes) return;
    try {
      const cwd = pathOf(p, "cwd");
      const toolName = str(p, "tool_name", 256);
      const input = obj(p, "tool_input");
      const command = input ? str(input, "command", 64 * 1024) : undefined;
      lanes.observeHook({
        threadId: thread.id,
        projectId: thread.projectId,
        event,
        ...(cwd ? { cwd } : {}),
        ...(toolName ? { toolName } : {}),
        ...(command ? { command } : {}),
      });
    } catch (err) {
      this.deps.log?.("lane observation failed", err);
    }
  }

  private onPostToolUse(thread: Thread, sid: string, p: Payload, now: number): void {
    const broker = this.deps.permissions;
    const toolName = str(p, "tool_name", 256);
    const toolInput = obj(p, "tool_input");
    if (broker && toolName && toolInput) {
      // D16: the tool ran, so its card (if any) was answered Yes in the terminal.
      broker.cancelForSession(sid, "answered_in_terminal", { toolName, inputDigest: inputDigest(toolInput) });
    }
    this.applyAgents("PostToolUse", thread, sid, p, now);
    this.leaveNeedsInput(thread.id);
    if (this.deps.branches && toolName === "Bash" && toolInput) {
      const command = str(toolInput, "command", 64 * 1024);
      if (command) this.deps.branches.observeHook({ threadId: thread.id, toolName, command });
    }
  }

  private onStatusline(thread: Thread, sid: string | undefined, p: Payload, now: number): void {
    const { store, bus } = this.deps;
    this.statuslines.take(thread.id, p, now);
    // Unmanaged threads take the session name as their title until the user renames them.
    const name = str(p, "session_name", 200);
    if (thread.unmanaged && sid && name && thread.title === unmanagedTitle(sid)) {
      const title = singleLine(name).slice(0, 120);
      if (title) {
        const t = store.updateThread(thread.id, { title });
        bus.publish("thread.updated", { thread: t }, t.id);
      }
    }
  }

  // -- helpers ----------------------------------------------------------------------------------

  private applyAgents(event: HookEventName, thread: Thread, sid: string, p: Payload, now: number): void {
    const map = this.deps.agentSignals ?? signalsForHook;
    for (const signal of map(event, p, { threadId: thread.id, sessionId: sid, at: now })) {
      try {
        this.agents.apply(signal);
      } catch (err) {
        this.deps.log?.(`agent tracking failed on ${event}`, err);
      }
    }
  }

  /** Status transitions with Q8's rule: `done` is only left by new activity. */
  private setStatus(threadId: string, next: ThreadStatus): void {
    const current = this.deps.store.getThread(threadId);
    if (!current || current.status === next) return;
    if (current.status === "done" && (next === "idle" || next === "exited")) return;
    this.deps.threads.setStatus(threadId, next);
  }

  /** `unsure`: Claude may go on with a queued prompt; the thread stays `working` until its screen has told. */
  private turnEnded(threadId: string, unsure: boolean): void {
    const working = this.deps.store.getThread(threadId)?.status === "working";
    if (unsure && working && this.deps.recheckTurn?.(threadId, { ended: true })) return;
    this.setStatus(threadId, "idle");
  }

  private leaveNeedsInput(threadId: string): void {
    const current = this.deps.store.getThread(threadId);
    if (current?.status !== "needs_input") return;
    if ((this.deps.permissions?.pendingCount(threadId) ?? 0) > 0) return;
    this.setStatus(threadId, "working");
  }

  /** D18/Q9: show the mode Claude Code reports; never force one. */
  private notePermissionMode(threadId: string, p: Payload): void {
    const mode = str(p, "permission_mode", 64);
    if (!mode || !PERMISSION_MODE_RE.test(mode)) return;
    const current = this.deps.store.getThread(threadId);
    if (!current || current.permissionMode === mode) return;
    const updated = this.deps.store.updateThread(threadId, { permissionMode: mode });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
  }

  /** D2: a transcript path is trusted only if it names `<sid>.jsonl` and the file exists. */
  private validTranscript(p: Payload, sid: string): string | undefined {
    const path = pathOf(p, "transcript_path");
    if (!path || basename(path) !== `${sid}.jsonl` || !SESSION_ID_RE.test(sid)) return undefined;
    return this.exists(path) ? path : undefined;
  }

  /** Later hooks report the real path (D2): store it once and arm the tailer. */
  private trackTranscript(threadId: string, sid: string, p: Payload): void {
    const path = pathOf(p, "transcript_path");
    if (!path) return;
    const session = this.deps.store.getSession(sid);
    if (!session || session.threadId !== threadId || session.transcriptPath === path) return;
    if (!this.validTranscript(p, sid)) return;
    const updated = this.deps.store.updateSession(sid, { transcriptPath: path });
    this.deps.bus.publish("session.updated", { session: updated }, threadId);
    this.deps.tailer?.track(sid, { transcriptPath: path, threadId, ...(updated.cwd ? { cwd: updated.cwd } : {}) });
  }
}

export function createHookIngestService(deps: HookIngestServiceDeps): DaemonHookIngest {
  return new DaemonHookIngest(deps);
}
