import type {
  Agent,
  CreateProjectRequest,
  CreateThreadRequest,
  DeleteThreadResponse,
  Event,
  EventType,
  ForkThreadRequest,
  LaneShellResponse,
  PermissionDecision,
  PermissionRequest,
  Project,
  PromptRequest,
  PromptResponse,
  Thread,
  ThreadStatus,
  TranscriptMessage,
  TranscriptPage,
  UpdateThreadRequest,
} from "@ccx/protocol";
import type { ConnectionState, DaemonClient, DaemonState, TranscriptQuery, Unsubscribe } from "./client";
import {
  SEED_IDS,
  SPAWN_LABELS,
  seedConflicts,
  seedState,
  seedTranscript,
  sessionIdFor,
  statusline,
} from "./mock-seed";
import { applyEvent, emptyState } from "./reduce";

export interface MockDaemonOptions {
  /**
   * `default`: 2 repo projects covering every thread status, plus the `acme` workspace (ADR 0003) with lanes.
   * `empty`: no projects (empty state).
   */
  seed?: "default" | "empty";
  /** Run the timed simulation (status changes, subagents, statusline ticks). */
  simulate?: boolean;
  /** Simulation step interval. */
  tickMs?: number;
  /** Start in an outage (daemon-down banner) after the first snapshot. */
  startDown?: boolean;
  /** Injectable clock, for tests. */
  now?: () => number;
}

/** Simulated round-trip latency so the UI never relies on synchronous replies. */
const LATENCY_MS = 40;

/** Error shaped like the daemon's (`ErrorResponse.error.code`). */
export class MockDaemonError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MockDaemonError";
  }
}

type Payload<T extends EventType> = Extract<Event, { type: T }>["payload"];

/**
 * In-memory daemon for building the UI without the real one.
 * Owns a `DaemonState`, mutates it only through `applyEvent`, and streams the same events the daemon would
 * (`packages/protocol` Event union). `tick()` advances the scripted simulation one step and is public so tests
 * can drive it deterministically without timers.
 */
export class MockDaemonClient implements DaemonClient {
  readonly kind = "mock" as const;
  private state: DaemonState;
  private readonly listeners = new Set<(e: Event) => void>();
  private readonly connListeners = new Set<(s: ConnectionState) => void>();
  private conn: ConnectionState = { status: "open", attempt: 0 };
  /** Full scripted transcript per Claude agent id, and how much of it has been "written" so far. */
  private readonly transcripts = new Map<string, { script: TranscriptMessage[]; emitted: number }>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private outageTimer: ReturnType<typeof setTimeout> | undefined;
  private step = 0;
  private spawned = 0;
  private idSeq = 0;
  private seq = 0;
  private readonly shells = new Set<string>();
  /** `lane.conflict` warnings announced once, on the first subscription (like the daemon after a scan). */
  private pendingConflicts: ReturnType<typeof seedConflicts>;

  constructor(private readonly opts: MockDaemonOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.state = opts.seed === "empty" ? emptyState() : seedState(this.now());
    this.pendingConflicts = seedConflicts(this.state.lanes ?? []);
    for (const a of this.state.agents) this.registerTranscript(a);
    if (opts.startDown) {
      this.conn = {
        status: "down",
        attempt: 4,
        since: this.now() - 42_000,
        nextRetryAt: this.now() + 8_000,
        error: "ECONNREFUSED 127.0.0.1:47800",
      };
    }
    if (opts.simulate) this.start();
  }

  // ── DaemonClient ────────────────────────────────────────────────────────────

  async getState(): Promise<DaemonState> {
    await delay(LATENCY_MS);
    return structuredClone(this.state);
  }

  subscribe(onEvent: (event: Event) => void): Unsubscribe {
    this.listeners.add(onEvent);
    const conflicts = this.pendingConflicts.splice(0);
    if (conflicts.length > 0) {
      setTimeout(() => {
        for (const c of conflicts) this.emit("lane.conflict", c, c.threadIds[0]);
      }, 0);
    }
    return () => this.listeners.delete(onEvent);
  }

  connection(): ConnectionState {
    return this.conn;
  }

  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe {
    this.connListeners.add(listener);
    return () => this.connListeners.delete(listener);
  }

  reconnect(): void {
    clearTimeout(this.outageTimer);
    this.setConnection({ status: "open", attempt: 0 });
  }

  /**
   * Registers a folder. The mock cannot look at the disk, so a path whose last segment is `acme` or contains
   * `workspace` counts as a workspace; anything else is a repo. A known path returns the existing project.
   */
  async createProject(req: CreateProjectRequest): Promise<Project> {
    await this.online();
    const repoPath = req.repoPath.trim().replace(/\/+$/, "") || "/";
    if (!repoPath.startsWith("/")) throw new MockDaemonError("bad_request", `repoPath must be absolute: ${repoPath}`);
    const existing = this.state.projects.find((p) => p.repoPath === repoPath);
    if (existing) return existing;
    const base = repoPath.split("/").filter(Boolean).at(-1) ?? "root";
    const project: Project = {
      id: `prj_new_${++this.idSeq}`,
      name: req.name?.trim() || base,
      repoPath,
      kind: /^acme$|workspace/i.test(base) ? "workspace" : "repo",
      createdAt: this.now(),
      pinned: false,
    };
    this.emit("project.created", { project });
    return project;
  }

  async openLaneShell(laneId: string): Promise<LaneShellResponse> {
    await this.online();
    if (!(this.state.lanes ?? []).some((l) => l.id === laneId)) {
      throw new MockDaemonError("not_found", `lane ${laneId} not found`);
    }
    const created = !this.shells.has(laneId);
    this.shells.add(laneId);
    return { ok: true, laneId, tmuxWindow: laneId, created };
  }

  async createThread(req: CreateThreadRequest): Promise<Thread> {
    await this.online();
    const projectId = req.projectId ?? this.state.projects[0]?.id ?? "";
    this.assertProject(projectId);
    const t = this.newThread({
      projectId,
      title: req.title ?? `thread ${this.countThreads(projectId) + 1}`,
      kind: req.kind ?? "task",
      status: req.prompt ? "working" : "idle",
    });
    this.emit("thread.created", { thread: t }, t.id);
    this.emitStatusline(t.id, "Opus", 0, 0);
    return t;
  }

  async fork(threadId: string, req: ForkThreadRequest = {}): Promise<Thread> {
    await this.online();
    const parent = this.thread(threadId);
    const index = 8 + (this.idSeq % 17);
    const t = this.newThread({
      projectId: parent.projectId,
      title: req.title ?? `${parent.title} fork`,
      kind: "fork",
      status: req.prompt ? "working" : "idle",
      parentThreadId: parent.id,
      forkPointMessageUuid: `msg_${parent.id.slice(4)}_${String(index).padStart(4, "0")}`,
      forkPointMessageIndex: index,
      // A fork shares the parent's folder unless it asks for its own worktree (workspace forks always share).
      ...(req.worktree ? {} : sharedPlace(parent)),
    });
    this.emit("thread.created", { thread: t }, t.id);
    const sl = this.state.statuslines.find((s) => s.threadId === parent.id);
    this.emitStatusline(t.id, sl?.model ?? "Opus", sl?.contextPct ?? 0, 0);
    return t;
  }

  async updateThread(threadId: string, req: UpdateThreadRequest): Promise<Thread> {
    await this.online();
    const t = this.thread(threadId);
    const next: Thread = { ...t, updatedAt: this.now() };
    if (req.title !== undefined) next.title = req.title.replace(/[\u0000-\u001f]+/g, " ");
    if (req.pinned !== undefined) next.pinned = req.pinned;
    if (req.statusNote === null) delete next.statusNote;
    else if (req.statusNote !== undefined) next.statusNote = req.statusNote;
    if (req.done === true) next.status = "done";
    else if (req.done === false && t.status === "done") next.status = "idle";
    this.emit("thread.updated", { thread: next }, threadId);
    return next;
  }

  async openThread(threadId: string): Promise<void> {
    await this.online();
    const t = this.thread(threadId);
    if (t.unmanaged) throw new MockDaemonError("conflict", "unmanaged threads have no tmux window");
    if (t.status !== "exited" && t.status !== "dormant") return;
    const { exitCode: _, ...rest } = t;
    this.emit("thread.updated", { thread: { ...rest, status: "idle", updatedAt: this.now() } }, threadId);
  }

  async adoptThread(threadId: string, _force = false): Promise<void> {
    await this.online();
    const t = this.thread(threadId);
    if (!t.unmanaged) throw new MockDaemonError("conflict", "already managed by ccx");
    const { unmanaged: _, ...rest } = t;
    this.emit("thread.updated", { thread: { ...rest, tmuxWindow: t.id, status: "idle", updatedAt: this.now() } }, threadId);
  }

  async trustThread(threadId: string): Promise<void> {
    await this.online();
    const t = this.thread(threadId);
    if (!t.awaitingTrust) throw new MockDaemonError("conflict", "no trust dialog on screen");
    const { awaitingTrust: _, ...rest } = t;
    this.emit("thread.updated", { thread: { ...rest, status: "idle", updatedAt: this.now() } }, threadId);
  }

  async prompt(threadId: string, req: PromptRequest): Promise<PromptResponse> {
    await this.online();
    const t = this.thread(threadId);
    if (t.unmanaged) throw new MockDaemonError("conflict", "unmanaged threads are read-only");
    if (t.status === "needs_input" || t.awaitingTrust) throw new MockDaemonError("conflict", "a dialog is on screen");
    if (!req.text.trim()) return { ok: true };
    const launched = t.status === "dormant" || t.status === "exited";
    this.setStatus(threadId, "working");
    return { ok: true, delivery: launched ? "launched" : "submitted" };
  }

  async deleteThread(threadId: string): Promise<DeleteThreadResponse> {
    await this.online();
    // Forks of a deleted thread are re-parented to its parent, never silently deleted.
    const deleted = this.thread(threadId);
    for (const child of this.state.threads.filter((t) => t.parentThreadId === threadId)) {
      const next: Thread = { ...child, updatedAt: this.now() };
      if (deleted.parentThreadId) next.parentThreadId = deleted.parentThreadId;
      else delete next.parentThreadId;
      this.emit("thread.updated", { thread: next }, next.id);
    }
    this.emit("thread.deleted", { threadId }, threadId);
    const shared = !deleted.worktreePath || this.state.threads.some((t) => t.worktreePath === deleted.worktreePath);
    return { threadId, windowKilled: !deleted.unmanaged, worktreeRemoved: !shared, branchDeleted: false };
  }

  async decidePermission(
    p: PermissionRequest,
    decision: PermissionDecision,
    message?: string,
  ): Promise<PermissionRequest> {
    await this.online();
    const current = this.state.permissions.find((x) => x.id === p.id);
    if (!current) throw new MockDaemonError("gone", `permission ${p.id} is no longer pending`);
    if (current.threadId !== p.threadId || current.inputDigest !== p.inputDigest) {
      throw new MockDaemonError("conflict", "threadId or inputDigest does not match the request");
    }
    const settled: PermissionRequest = {
      ...current,
      status: decision === "allow" ? "allowed" : "denied",
      decidedBy: "local",
      resolvedAt: this.now(),
      ...(decision === "deny" && message ? { message } : {}),
    };
    this.emit("permission.resolved", { permission: settled }, p.threadId);
    this.setStatus(p.threadId, decision === "allow" ? "working" : "idle");
    return settled;
  }

  async getTranscript(threadId: string, q: TranscriptQuery = {}): Promise<TranscriptPage> {
    await this.online();
    const t = this.thread(threadId);
    const sessionId = q.sessionId ?? t.activeSessionId ?? sessionIdFor(threadId);
    const entry = q.agentId ? this.transcripts.get(q.agentId) : undefined;
    if (q.agentId && !entry) throw new MockDaemonError("not_found", `no transcript for agent ${q.agentId}`);
    return {
      threadId,
      sessionId,
      ...(q.agentId ? { agentId: q.agentId } : {}),
      messages: entry ? entry.script.slice(0, entry.emitted) : [],
    };
  }

  // ── Simulation ──────────────────────────────────────────────────────────────

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 2_500);
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.outageTimer);
    this.timer = undefined;
  }

  /** Snapshot without latency, for tests and the mock terminal. */
  peek(): DaemonState {
    return this.state;
  }

  /** Advance the scripted simulation by one step. No-op while the connection is not open. */
  tick(): void {
    if (this.conn.status !== "open") return;
    const n = this.step++;
    this.tickStatuslines();
    this.tickAgents();
    this.tickMainThreadStatus(n);
    if (n % 5 === 2) this.spawnSubagent();
  }

  /** The session removed a lane's worktree (`git worktree remove`): the daemon's next scan reports `lane.removed`. */
  removeLane(laneId: string): void {
    const lane = this.state.lanes?.find((l) => l.id === laneId);
    if (lane) this.emit("lane.removed", { laneId, projectId: lane.projectId }, lane.threadId);
  }

  /** Drop the connection: reconnecting with backoff, then down. `reconnect()` restores it. */
  simulateOutage(): void {
    clearTimeout(this.outageTimer);
    const since = this.now();
    const escalate = (attempt: number) => {
      const backoff = Math.min(8_000, 1_000 * 2 ** (attempt - 1));
      this.setConnection({
        status: attempt >= 3 ? "down" : "reconnecting",
        attempt,
        since,
        nextRetryAt: this.now() + backoff,
        error: "ECONNREFUSED 127.0.0.1:47800",
      });
      this.outageTimer = setTimeout(() => escalate(attempt + 1), backoff);
    };
    escalate(1);
  }

  private tickStatuslines(): void {
    const working = new Set(this.state.threads.filter((t) => t.status === "working").map((t) => t.id));
    for (const s of this.state.statuslines) {
      if (!working.has(s.threadId)) continue;
      const contextPct = Math.min(97, (s.contextPct ?? 0) + 1);
      this.emit(
        "statusline",
        {
          statusline: {
            ...s,
            contextPct,
            contextTokens: Math.round((contextPct / 100) * 200_000),
            costUsd: round2((s.costUsd ?? 0) + 0.04),
            limit5hPct: Math.min(100, (s.limit5hPct ?? 0) + 1),
            limit7dPct: (s.limit7dPct ?? 0) + (this.step % 4 === 0 ? 1 : 0),
            updatedAt: this.now(),
          },
        },
        s.threadId,
      );
    }
  }

  /** `starting` agents get their agent id and start running; running subagents stream, then end. */
  private tickAgents(): void {
    for (const a of this.state.agents) {
      if (a.status === "starting") {
        const running: Agent = {
          ...a,
          status: "running",
          ...(a.kind === "subagent" ? { agentId: `agt_${a.id.slice(6)}`, agentType: "general-purpose" } : {}),
        };
        this.registerTranscript(running, 1);
        this.emit("agent.updated", { agent: running }, a.threadId);
        continue;
      }
      if (a.status !== "running" || a.kind !== "subagent" || !a.agentId) continue;
      const t = this.transcripts.get(a.agentId);
      if (!t) continue;
      const next = t.script[t.emitted];
      if (next) {
        t.emitted++;
        this.emit(
          "transcript.appended",
          { threadId: a.threadId, sessionId: a.sessionId, agentId: a.agentId, messages: [next] },
          a.threadId,
        );
      } else {
        // Every third spawned subagent fails, so the failed counter moves too.
        const failed = a.label.endsWith("#3") || a.label.endsWith("#6");
        this.emit(
          "agent.ended",
          { agent: { ...a, status: failed ? "failed" : "done", endedAt: this.now() } },
          a.threadId,
        );
      }
    }
  }

  /** feat-auth cycles working → needs_input → idle → working so the status dot visibly moves. */
  private tickMainThreadStatus(n: number): void {
    const phase = n % 6;
    const id = SEED_IDS.featAuth;
    if (!this.state.threads.some((t) => t.id === id)) return;
    if (phase === 3) this.setStatus(id, "needs_input");
    else if (phase === 4) this.setStatus(id, "idle");
    else if (phase === 5) this.setStatus(id, "working");
  }

  private spawnSubagent(): void {
    const host = this.state.threads.find((t) => t.status === "working");
    if (!host) return;
    this.spawned++;
    const base = SPAWN_LABELS[(this.spawned - 1) % SPAWN_LABELS.length] ?? "task";
    const a: Agent = {
      id: `toolu_sim_${this.spawned}`,
      threadId: host.id,
      sessionId: host.activeSessionId ?? sessionIdFor(host.id),
      kind: "subagent",
      label: `${base} #${this.spawned}`,
      status: "starting",
      startedAt: this.now(),
    };
    this.emit("agent.started", { agent: a }, host.id);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private registerTranscript(a: Agent, emitted?: number): void {
    if (a.kind !== "subagent" || !a.agentId || this.transcripts.has(a.agentId)) return;
    const script = seedTranscript(a, a.label.replace(/ #\d+$/, "-sim"));
    // Running seed agents are mid-way through their transcript; finished ones are complete.
    const done = emitted ?? (a.status === "running" ? Math.ceil(script.length / 2) + 1 : script.length);
    this.transcripts.set(a.agentId, { script, emitted: Math.min(done, script.length) });
  }

  private emit<T extends EventType>(type: T, payload: Payload<T>, threadId?: string): void {
    const event = { type, payload, seq: ++this.seq, ts: this.now(), ...(threadId ? { threadId } : {}) } as Event;
    this.state = applyEvent(this.state, event);
    for (const l of this.listeners) l(event);
  }

  private emitStatusline(threadId: string, model: string, contextPct: number, costUsd: number): void {
    const any = this.state.statuslines[0];
    this.emit(
      "statusline",
      {
        statusline: statusline(threadId, this.now(), {
          model,
          contextPct,
          contextTokens: Math.round((contextPct / 100) * 200_000),
          costUsd,
          ...(any?.limit5hPct !== undefined ? { limit5hPct: any.limit5hPct } : {}),
          ...(any?.limit7dPct !== undefined ? { limit7dPct: any.limit7dPct } : {}),
        }),
      },
      threadId,
    );
  }

  private setStatus(threadId: string, status: ThreadStatus): void {
    const t = this.thread(threadId);
    if (t.status === status) return;
    this.emit("thread.status", { threadId, status, previousStatus: t.status }, threadId);
  }

  private setConnection(next: ConnectionState): void {
    this.conn = next;
    for (const l of this.connListeners) l(next);
  }

  private newThread(p: Pick<Thread, "projectId" | "title" | "kind" | "status"> & Partial<Thread>): Thread {
    const seq = ++this.idSeq;
    const id = `thr_new_${seq}`;
    const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const session = sessionIdFor(id);
    const project = this.state.projects.find((x) => x.id === p.projectId);
    // ADR 0003: workspace threads run at the workspace root with no ccx worktree or branch.
    const place =
      project?.kind === "workspace"
        ? { cwd: project.repoPath }
        : {
            worktreePath: `/Users/me/.ccx/worktrees/${slug}`,
            branch: `ccx/${slug}`,
            cwd: `/Users/me/.ccx/worktrees/${slug}`,
          };
    return {
      id,
      ...place,
      tmuxWindow: id,
      pinned: false,
      sessionIds: [session],
      activeSessionId: session,
      createdAt: this.now(),
      updatedAt: this.now(),
      ...p,
    };
  }

  private thread(id: string): Thread {
    const t = this.state.threads.find((x) => x.id === id);
    if (!t) throw new MockDaemonError("not_found", `unknown thread ${id}`);
    return t;
  }

  /**
   * Simulated latency; commands fail while the daemon is unreachable, exactly like the real client's fetches.
   * `getState` stays available so the `down` scenario can show the last known state.
   */
  private async online(): Promise<void> {
    await delay(LATENCY_MS);
    if (this.conn.status !== "open") throw new Error(this.conn.error ?? "daemon unreachable");
  }

  private assertProject(id: string): void {
    if (!this.state.projects.some((p) => p.id === id)) throw new MockDaemonError("not_found", `unknown project ${id}`);
  }

  private countThreads(projectId: string): number {
    return this.state.threads.filter((t) => t.projectId === projectId).length;
  }
}

function sharedPlace(parent: Thread): Partial<Thread> {
  const place: Partial<Thread> = {};
  if (parent.worktreePath) place.worktreePath = parent.worktreePath;
  if (parent.branch) place.branch = parent.branch;
  const cwd = parent.cwd ?? parent.worktreePath;
  if (cwd) place.cwd = cwd;
  return place;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const round2 = (n: number) => Math.round(n * 100) / 100;
