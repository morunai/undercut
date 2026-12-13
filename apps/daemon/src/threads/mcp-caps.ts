/**
 * MCP spawn controls (ADR 0002 D17, C25–C27, with the §1a baseline adopted on 2026-12-13).
 *
 * A request is MCP-origin when it carries the calling thread in `X-Ccx-Thread-Id` (packages/mcp sends
 * CCX_THREAD_ID there on every call). Only those spawns are capped (H4 baseline); user-origin creation from the
 * CLI, desktop or iOS is never blocked.
 *
 * - caller must be an existing managed thread;
 * - H3: the target project must already be registered (projectId); never a raw `repoPath`;
 * - live MCP-spawned threads (not done/failed): 20; live MCP-spawned children per parent: 4;
 * - depth through MCP ancestry (`spawnedBy` chain): 3;
 * - rate: 1 spawn per 20 s per parent, 10 per hour overall;
 * - H5: the prompt (≤ 8 KiB) is accepted but logged in full in the audit log, and the thread records
 *   `spawnedBy` so the apps can badge it "from Claude (thread X)".
 *
 * Every denial answers a CcxError Claude can read ("cap reached: …") and writes an `mcp.denied` audit entry.
 * admit() is synchronous, so check + reservation cannot interleave with another spawn.
 */
import type { Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, Store } from "../interfaces";
import type { AuditLog } from "../permissions/audit";

export interface McpSpawnLimits {
  maxLiveSpawned: number;
  maxChildrenPerParent: number;
  maxDepth: number;
  perParentIntervalMs: number;
  globalPerHour: number;
  maxPromptBytes: number;
}

export const DEFAULT_MCP_SPAWN_LIMITS: McpSpawnLimits = {
  maxLiveSpawned: 20,
  maxChildrenPerParent: 4,
  maxDepth: 3,
  perParentIntervalMs: 20_000,
  globalPerHour: 10,
  maxPromptBytes: 8 * 1024,
};

const HOUR_MS = 60 * 60 * 1000;
const NOT_LIVE: ReadonlySet<Thread["status"]> = new Set(["done", "failed"]);

export interface McpSpawnRequest {
  /** `thread` = spawn_thread (POST /v1/threads), `fork` = spawn_fork (POST /v1/threads/:id/fork). */
  op: "thread" | "fork";
  projectId?: string;
  repoPath?: string;
  /** Fork source (must be the caller itself or one of its descendants' sources; see admit). */
  forkOf?: string;
  title?: string;
  prompt?: string;
}

export interface McpSpawnGuardDeps {
  store: Pick<Store, "getThread" | "listThreads">;
  clock: Clock;
  audit?: AuditLog;
  limits?: Partial<McpSpawnLimits>;
}

export class McpSpawnGuard {
  private readonly limits: McpSpawnLimits;
  /** Spawn times per parent (rate), and overall (hourly). */
  private readonly perParent = new Map<string, number>();
  private readonly recent: number[] = [];
  /** Spawns admitted but not yet in the store, per parent (closes the check-then-insert window). */
  private readonly inFlight = new Map<string, number>();
  private inFlightTotal = 0;

  constructor(private readonly deps: McpSpawnGuardDeps) {
    this.limits = { ...DEFAULT_MCP_SPAWN_LIMITS, ...deps.limits };
  }

  /**
   * Check every cap for a spawn by `callerId`; on success reserve a slot and return its release function
   * (call it once the thread row exists or the spawn failed). Throws CcxError and audits `mcp.denied` otherwise.
   */
  admit(callerId: string, req: McpSpawnRequest): () => void {
    const deny = (code: "forbidden" | "rate_limited" | "bad_request", reason: string): never => {
      this.deps.audit?.write({
        kind: "mcp.denied",
        actor: { credential: "local" },
        threadId: callerId,
        op: req.op,
        reason,
        ...(req.projectId ? { projectId: req.projectId } : {}),
        ...(req.forkOf ? { forkOf: req.forkOf } : {}),
      });
      throw new CcxError(code, code === "bad_request" ? reason : `cap reached: ${reason}`);
    };

    const caller = this.deps.store.getThread(callerId);
    if (!caller || caller.unmanaged) deny("forbidden", `calling thread ${callerId} is not a ccx-managed thread`);
    const parent = caller as Thread;
    if (req.repoPath !== undefined) deny("bad_request", "MCP spawns name a registered project, never a path");
    if (req.op === "fork" && req.forkOf !== parent.id) {
      deny("forbidden", "spawn_fork may only fork the calling thread");
    }
    if (req.prompt !== undefined && Buffer.byteLength(req.prompt) > this.limits.maxPromptBytes) {
      deny("bad_request", `prompt exceeds ${this.limits.maxPromptBytes} bytes`);
    }

    const depth = this.depthOf(parent) + 1;
    if (depth > this.limits.maxDepth) {
      deny("forbidden", `spawn depth ${depth} exceeds ${this.limits.maxDepth} (threads spawned through MCP)`);
    }

    const spawned = this.deps.store.listThreads().filter((t) => t.spawnedBy !== undefined && !NOT_LIVE.has(t.status));
    if (spawned.length + this.inFlightTotal >= this.limits.maxLiveSpawned) {
      deny("rate_limited", `${this.limits.maxLiveSpawned} live threads spawned through MCP`);
    }
    const children = spawned.filter((t) => t.spawnedBy === parent.id).length + (this.inFlight.get(parent.id) ?? 0);
    if (children >= this.limits.maxChildrenPerParent) {
      deny("rate_limited", `thread ${parent.id} already has ${this.limits.maxChildrenPerParent} live spawned threads`);
    }

    const now = this.deps.clock.now();
    const last = this.perParent.get(parent.id);
    if (last !== undefined && now - last < this.limits.perParentIntervalMs) {
      deny("rate_limited", `one spawn per ${Math.round(this.limits.perParentIntervalMs / 1000)} s per thread`);
    }
    while (this.recent.length > 0 && now - (this.recent[0] as number) >= HOUR_MS) this.recent.shift();
    if (this.recent.length >= this.limits.globalPerHour) {
      deny("rate_limited", `${this.limits.globalPerHour} MCP spawns per hour`);
    }

    // Admitted: rate slots are spent even if the launch fails later (a failing loop must not retry freely).
    this.perParent.set(parent.id, now);
    this.recent.push(now);
    this.inFlight.set(parent.id, (this.inFlight.get(parent.id) ?? 0) + 1);
    this.inFlightTotal++;
    this.deps.audit?.write({
      kind: "mcp.spawn",
      actor: { credential: "local" },
      threadId: parent.id,
      op: req.op,
      depth,
      ...(req.projectId ? { projectId: req.projectId } : {}),
      ...(req.title ? { title: req.title } : {}),
      // H5 baseline: the prompt Claude sent is logged in full (secrets redacted by the audit writer).
      ...(req.prompt !== undefined ? { prompt: req.prompt } : {}),
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.inFlight.get(parent.id) ?? 1) - 1;
      if (n <= 0) this.inFlight.delete(parent.id);
      else this.inFlight.set(parent.id, n);
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
    };
  }

  /** Number of `spawnedBy` hops above `thread` (0 for a user-created thread). Cycles and gaps end the walk. */
  private depthOf(thread: Thread): number {
    let depth = 0;
    const seen = new Set<string>([thread.id]);
    let cur: Thread | undefined = thread;
    while (cur?.spawnedBy !== undefined && !seen.has(cur.spawnedBy)) {
      depth++;
      seen.add(cur.spawnedBy);
      cur = this.deps.store.getThread(cur.spawnedBy);
    }
    return depth;
  }
}
