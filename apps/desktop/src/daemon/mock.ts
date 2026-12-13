import type {
  Agent,
  CreateThreadRequest,
  DaemonEvent,
  DaemonState,
  ForkThreadRequest,
  NormalizedMessage,
  PermissionDecision,
  Thread,
  ThreadStatus,
} from "@/protocol/types";
import type { ConnectionState, DaemonClient, Unsubscribe } from "./client";
import { SEED_IDS, SPAWN_LABELS, seedState, seedTranscript, statusline } from "./mock-seed";
import { applyEvent, emptyState } from "./reduce";

export interface MockDaemonOptions {
  /** `default`: 2 projects / 5 threads. `empty`: no projects (empty state). */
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

/**
 * In-memory daemon for building the UI before the real one exists.
 * Owns a `DaemonState`, mutates it only through `applyEvent`, and streams the same events a
 * real daemon would. `tick()` advances the scripted simulation one step and is public so
 * tests can drive it deterministically without timers.
 */
export class MockDaemonClient implements DaemonClient {
  private state: DaemonState;
  private readonly listeners = new Set<(e: DaemonEvent) => void>();
  private readonly connListeners = new Set<(s: ConnectionState) => void>();
  private conn: ConnectionState = { status: "open", attempt: 0 };
  /** Full scripted transcript per agent, and how much of it has been "written" so far. */
  private readonly transcripts = new Map<string, { script: NormalizedMessage[]; emitted: number }>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private outageTimer: ReturnType<typeof setTimeout> | undefined;
  private step = 0;
  private spawned = 0;
  private idSeq = 0;

  constructor(private readonly opts: MockDaemonOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.state = opts.seed === "empty" ? emptyState() : seedState(this.now());
    for (const a of this.state.agents) this.registerTranscript(a);
    if (opts.startDown) this.conn = { status: "down", attempt: 4, nextRetryAt: this.now() + 8_000, error: "ECONNREFUSED 127.0.0.1:7777" };
    if (opts.simulate) this.start();
  }

  // ── DaemonClient ────────────────────────────────────────────────────────────

  async getState(): Promise<DaemonState> {
    await delay(LATENCY_MS);
    return structuredClone(this.state);
  }

  subscribe(onEvent: (event: DaemonEvent) => void): Unsubscribe {
    this.listeners.add(onEvent);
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

  async createThread(req: CreateThreadRequest): Promise<Thread> {
    await delay(LATENCY_MS);
    this.assertOnline();
    this.assertProject(req.projectId);
    const t = this.newThread({
      projectId: req.projectId,
      title: req.title ?? `thread ${this.countThreads(req.projectId) + 1}`,
      kind: req.kind ?? "issue",
      status: req.prompt ? "working" : "idle",
    });
    this.emit({ type: "thread.upserted", threadId: t.id, payload: { thread: t }, ts: this.iso() });
    this.emitStatusline(t.id, "Opus", 0, 0);
    return t;
  }

  async fork(threadId: string, req: ForkThreadRequest = {}): Promise<Thread> {
    await delay(LATENCY_MS);
    this.assertOnline();
    const parent = this.thread(threadId);
    const index = 8 + (this.idSeq % 17);
    const t = this.newThread({
      projectId: parent.projectId,
      title: req.title ?? `${parent.title} fork`,
      kind: "fork",
      status: req.prompt ? "working" : "idle",
      parentThreadId: parent.id,
      forkPointMessageUuid: `m_${parent.id.slice(2)}_${String(index).padStart(4, "0")}`,
      forkPointMessageIndex: index,
    });
    this.emit({ type: "thread.upserted", threadId: t.id, payload: { thread: t }, ts: this.iso() });
    const sl = this.state.statuslines.find((s) => s.threadId === parent.id);
    this.emitStatusline(t.id, sl?.model ?? "Opus", sl?.contextPct ?? 0, 0);
    return t;
  }

  async prompt(threadId: string, text: string): Promise<void> {
    await delay(LATENCY_MS);
    this.assertOnline();
    if (!text.trim()) return;
    this.setStatus(threadId, "working");
  }

  async deleteThread(threadId: string): Promise<void> {
    await delay(LATENCY_MS);
    this.assertOnline();
    // Forks of a deleted thread are re-parented to its parent, never silently deleted.
    const deleted = this.thread(threadId);
    for (const child of this.state.threads.filter((t) => t.parentThreadId === threadId)) {
      const next: Thread = { ...child, updatedAt: this.iso() };
      if (deleted.parentThreadId) next.parentThreadId = deleted.parentThreadId;
      else delete next.parentThreadId;
      this.emit({ type: "thread.upserted", threadId: next.id, payload: { thread: next }, ts: this.iso() });
    }
    this.emit({ type: "thread.deleted", threadId, payload: {}, ts: this.iso() });
  }

  async resolvePermission(permissionId: string, decision: PermissionDecision): Promise<void> {
    await delay(LATENCY_MS);
    this.assertOnline();
    const p = this.state.permissions.find((x) => x.id === permissionId);
    if (!p) throw new Error(`unknown permission ${permissionId}`);
    this.emit({ type: "permission.resolved", threadId: p.threadId, payload: { permissionId }, ts: this.iso() });
    this.setStatus(p.threadId, decision === "allow" ? "working" : "idle");
  }

  async getAgentTranscript(agentId: string): Promise<NormalizedMessage[]> {
    await delay(LATENCY_MS);
    this.assertOnline();
    const t = this.transcripts.get(agentId);
    return t ? t.script.slice(0, t.emitted) : [];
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

  /** Snapshot without latency, for tests. */
  peek(): DaemonState {
    return this.state;
  }

  /** Advance the scripted simulation by one step. No-op while the connection is not open. */
  tick(): void {
    if (this.conn.status !== "open") return;
    const n = this.step++;
    this.tickStatuslines();
    this.tickTranscripts();
    this.tickMainThreadStatus(n);
    if (n % 5 === 2) this.spawnSubagent();
  }

  /** Drop the connection: reconnecting with backoff, then down. `reconnect()` restores it. */
  simulateOutage(): void {
    clearTimeout(this.outageTimer);
    const escalate = (attempt: number) => {
      const backoff = Math.min(8_000, 1_000 * 2 ** (attempt - 1));
      this.setConnection({
        status: attempt >= 3 ? "down" : "reconnecting",
        attempt,
        nextRetryAt: this.now() + backoff,
        error: "ECONNREFUSED 127.0.0.1:7777",
      });
      this.outageTimer = setTimeout(() => escalate(attempt + 1), backoff);
    };
    escalate(1);
  }

  private tickStatuslines(): void {
    const working = new Set(this.state.threads.filter((t) => t.status === "working").map((t) => t.id));
    for (const s of this.state.statuslines) {
      if (!working.has(s.threadId)) continue;
      const contextPct = Math.min(97, s.contextPct + 1);
      this.emit({
        type: "statusline",
        threadId: s.threadId,
        payload: {
          statusline: {
            ...s,
            contextPct,
            contextTokens: Math.round((contextPct / 100) * 200_000),
            costUsd: round2(s.costUsd + 0.04),
            limit5hPct: Math.min(100, s.limit5hPct + 1),
            limit7dPct: s.limit7dPct + (this.step % 4 === 0 ? 1 : 0),
          },
        },
        ts: this.iso(),
      });
    }
  }

  private tickTranscripts(): void {
    for (const a of this.state.agents) {
      if (a.status !== "running" || a.kind !== "subagent") continue;
      const t = this.transcripts.get(a.id);
      if (!t) continue;
      const next = t.script[t.emitted];
      if (next) {
        t.emitted++;
        this.emit({ type: "agent.message", threadId: a.threadId, payload: { agentId: a.id, message: next }, ts: this.iso() });
      } else {
        // Every third spawned subagent fails, so the failed counter moves too.
        const failed = a.label.endsWith("#3") || a.label.endsWith("#6");
        this.emitAgent({ ...a, status: failed ? "failed" : "done", endedAt: this.iso() });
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
      sessionId: host.activeSessionId,
      kind: "subagent",
      label: `${base} #${this.spawned}`,
      status: "running",
      startedAt: this.iso(),
      transcriptPath: `~/.claude/projects/mock/toolu_sim_${this.spawned}.jsonl`,
    };
    this.registerTranscript(a, 1);
    this.emitAgent(a);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private registerTranscript(a: Agent, emitted?: number): void {
    if (a.kind !== "subagent") return;
    const script = seedTranscript(a.id, a.label.replace(/ #\d+$/, "-sim"), a.startedAt);
    // Running seed agents are mid-way through their transcript; finished ones are complete.
    const done = emitted ?? (a.status === "running" ? Math.ceil(script.length / 2) + 1 : script.length);
    this.transcripts.set(a.id, { script, emitted: Math.min(done, script.length) });
  }

  private emit(event: DaemonEvent): void {
    this.state = applyEvent(this.state, event);
    for (const l of this.listeners) l(event);
  }

  private emitAgent(agent: Agent): void {
    this.emit({ type: "agent.upserted", threadId: agent.threadId, payload: { agent }, ts: this.iso() });
  }

  private emitStatusline(threadId: string, model: string, contextPct: number, costUsd: number): void {
    const any = this.state.statuslines[0];
    this.emit({
      type: "statusline",
      threadId,
      payload: { statusline: statusline(threadId, model, contextPct, costUsd, any?.limit5hPct ?? 0, any?.limit7dPct ?? 0) },
      ts: this.iso(),
    });
  }

  private setStatus(threadId: string, status: ThreadStatus): void {
    const t = this.thread(threadId);
    if (t.status === status) return;
    const next = { ...t, status, updatedAt: this.iso() };
    this.emit({ type: "thread.upserted", threadId, payload: { thread: next }, ts: this.iso() });
  }

  private setConnection(next: ConnectionState): void {
    this.conn = next;
    for (const l of this.connListeners) l(next);
  }

  private newThread(p: Pick<Thread, "projectId" | "title" | "kind" | "status"> & Partial<Thread>): Thread {
    const seq = ++this.idSeq;
    const id = `t_new_${seq}`;
    const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const session = `s_new_${seq}`;
    return {
      id,
      worktreePath: `~/code/.ccx/worktrees/${slug}`,
      branch: `ccx/${slug}`,
      tmuxWindow: `ccx:${id}`,
      sessionIds: [session],
      activeSessionId: session,
      createdAt: this.iso(),
      updatedAt: this.iso(),
      ...p,
    };
  }

  private thread(id: string): Thread {
    const t = this.state.threads.find((x) => x.id === id);
    if (!t) throw new Error(`unknown thread ${id}`);
    return t;
  }

  /**
   * Commands fail while the daemon is unreachable, exactly like the real client's fetches would.
   * `getState` stays available so the `down` scenario can show the last known state.
   */
  private assertOnline(): void {
    if (this.conn.status !== "open") throw new Error(this.conn.error ?? "daemon unreachable");
  }

  private assertProject(id: string): void {
    if (!this.state.projects.some((p) => p.id === id)) throw new Error(`unknown project ${id}`);
  }

  private countThreads(projectId: string): number {
    return this.state.threads.filter((t) => t.projectId === projectId).length;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const round2 = (n: number) => Math.round(n * 100) / 100;
