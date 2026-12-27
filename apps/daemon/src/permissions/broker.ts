/**
 * PermissionBroker (ADR 0001 D12–D17, ADR 0002 D15 with the H2 baseline, DECISIONS 2026-12-13).
 *
 * - The PermissionRequest hook long-polls (`awaitOutcome`) while the TUI prompt is on screen; the first
 *   answer wins (D14). The record expires at createdAt + 580 s (hook client gives up at 590 s, Claude
 *   Code's hook timeout is 600 s), and the hook then gets `{}` (no decision → TUI prompt).
 * - Any authenticated client may decide (H2 baseline), bound to id + threadId + inputDigest, one-shot
 *   (Store.settlePermission compare-and-swap), expiring, audited (0002 D16). A decision is delivered
 *   only through a hook connection that is still open; otherwise the record is `cancelled` (0002 D15).
 * - Cancellation (S2/D16): hook disconnect (terminal No/Esc), matching PostToolUse or a later
 *   PreToolUse / Stop / UserPromptSubmit (terminal Yes), SessionEnd, thread deleted.
 * - toolUseId correlation (D17): most recent PreToolUse of the same session with the same tool name and
 *   input digest; a late PreToolUse fills it in and publishes `permission.updated`.
 * - Never decides on its own: no auto-approve, no allowlist, no persistent rules (0002 D15, S13).
 */
import {
  NO_PERMISSION_DECISION,
  PERMISSION_EXPIRY_MS,
  type PermissionDecidedBy,
  type PermissionDecisionRequest,
  type PermissionHookOutput,
  type PermissionRequest,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type {
  Clock,
  EventBus,
  PermissionBroker,
  PermissionCancelReason,
  PermissionOutcome,
  PermissionRequestInput,
  PermissionSettle,
  Store,
  ThreadService,
  Unsubscribe,
} from "../interfaces";
import { type AuditActor, type AuditLog, redact } from "./audit";
import { inputDigest, newPermissionId, SUMMARY_MAX, sanitizeLine, sanitizeText, summarize } from "./digest";
import { firePush, noopPusher, type Pusher } from "./push";
import { returnedInput } from "./returned-input";

/** PermissionRequestInput plus the hook's `agent_id` (subagent permission requests; UNVERIFIED in §5). */
export interface BrokerRequestInput extends PermissionRequestInput {
  agentId?: string;
}

/**
 * Filter for cancelForSession. The interface's `{toolName, inputDigest}` is a special case; `agentId`
 * (null = main agent) keeps a subagent's PreToolUse from cancelling the main agent's card and vice versa,
 * and `except` keeps a PreToolUse from cancelling its own request when the PreToolUse POST arrives after
 * the PermissionRequest one (separate hook processes).
 */
export interface CancelMatch {
  toolName?: string;
  inputDigest?: string;
  agentId?: string | null;
  except?: { toolName: string; inputDigest: string };
}

/** What the hook ingest needs (PermissionBroker with the wider inputs above). */
export interface HookPermissionBroker extends PermissionBroker {
  create(input: BrokerRequestInput): PermissionRequest;
  cancelForSession(sessionId: string, reason: PermissionCancelReason, match?: CancelMatch): PermissionRequest[];
  /** Pending records of a thread (needs_input bookkeeping). */
  pendingCount(threadId: string): number;
}

export interface TimerApi {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: TimerApi = {
  set(fn, ms) {
    const t = setTimeout(fn, Math.max(0, Math.min(ms, 2_147_483_647)));
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface PermissionBrokerDeps {
  store: Store;
  bus: EventBus;
  clock: Clock;
  /** Thread status (needs_input on create; working again when a decision or terminal No/Esc ends it). */
  threads?: Pick<ThreadService, "setStatus">;
  audit?: AuditLog;
  pusher?: Pusher;
  /** Default PERMISSION_EXPIRY_MS (580 s). */
  expiryMs?: number;
  /** How long a PreToolUse stays available for D17 correlation. Default 60 s. */
  correlationTtlMs?: number;
  timers?: TimerApi;
  random?: (n: number) => Uint8Array;
  log?: (message: string, err?: unknown) => void;
}

const DENY_MESSAGE_MAX = 2000;
const MAX_REMEMBERED_TOOL_USES = 1000;

type Waiter = (outcome: PermissionOutcome) => void;

/** D13 decision JSON for a settled record; `{}` (no decision) for anything but allowed/denied. */
export function hookOutputFor(
  permission: PermissionRequest,
  updatedInput?: Record<string, unknown>,
): PermissionHookOutput {
  if (permission.status === "allowed") {
    const decision = { behavior: "allow" as const, ...(updatedInput ? { updatedInput } : {}) };
    return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
  }
  if (permission.status === "denied") {
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", ...(permission.message ? { message: permission.message } : {}) },
      },
    };
  }
  return { ...NO_PERMISSION_DECISION };
}

function decidedByFor(reason: PermissionCancelReason): PermissionDecidedBy {
  return reason === "hook_disconnected" || reason === "answered_in_terminal" ? "terminal" : "daemon";
}

export class DaemonPermissionBroker implements HookPermissionBroker {
  private readonly waiters = new Map<string, Set<Waiter>>();
  /** threadId of every record with a live waiter (thread.deleted removes rows before we can settle them). */
  private readonly waiterThread = new Map<string, string>();
  private readonly timers = new Map<string, unknown>();
  /** agent context of pending records (null = main agent). In memory only. */
  private readonly agentOf = new Map<string, string | null>();
  /** D17: `${sessionId}\0${toolName}\0${digest}` → most recent PreToolUse. */
  private readonly toolUses = new Map<string, { toolUseId: string; at: number }>();
  private readonly expiryMs: number;
  private readonly ttl: number;
  private readonly timerApi: TimerApi;
  private readonly pusher: Pusher;
  private readonly unsubscribe: Unsubscribe;

  constructor(private readonly deps: PermissionBrokerDeps) {
    this.expiryMs = deps.expiryMs ?? PERMISSION_EXPIRY_MS;
    this.ttl = deps.correlationTtlMs ?? 60_000;
    this.timerApi = deps.timers ?? realTimers;
    this.pusher = deps.pusher ?? noopPusher;
    // Rows are deleted with the thread (cascade), so release their hooks with "no decision".
    this.unsubscribe = deps.bus.on("thread.deleted", (e) => this.releaseThread(e.payload.threadId));
  }

  create(input: BrokerRequestInput): PermissionRequest {
    const thread = this.deps.store.getThread(input.threadId);
    if (!thread) throw new CcxError("not_found", `thread ${input.threadId} not found`);
    if (thread.unmanaged) throw new CcxError("forbidden", "unmanaged sessions get no permission cards (Q6)");
    const now = this.deps.clock.now();
    const digest = inputDigest(input.toolInput);
    const toolUseId = input.sessionId ? this.takeToolUse(input.sessionId, input.toolName, digest, now) : undefined;
    const summary = summarize(input.toolName, input.toolInput);
    const record: PermissionRequest = {
      id: newPermissionId(this.deps.random),
      threadId: input.threadId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      toolName: input.toolName,
      toolInput: input.toolInput,
      inputDigest: digest,
      ...(summary ? { summary } : {}),
      ...(toolUseId ? { toolUseId } : {}),
      ...(input.permissionMode ? { permissionMode: sanitizeLine(input.permissionMode, 64) } : {}),
      createdAt: now,
      expiresAt: now + (input.expiryMs ?? this.expiryMs),
      status: "pending",
    };
    const inserted = this.deps.store.insertPermission(record);
    this.agentOf.set(inserted.id, input.agentId ?? null);
    this.deps.bus.publish("permission.requested", { permission: inserted }, inserted.threadId);
    if (thread.status !== "needs_input") this.deps.threads?.setStatus(thread.id, "needs_input");
    this.audit("permission.requested", inserted, { credential: "hook" });
    firePush(
      () => this.pusher.permissionRequested(inserted, this.deps.store.getThread(thread.id) ?? thread),
      this.deps.log,
    );
    this.timers.set(
      inserted.id,
      this.timerApi.set(() => this.expireDue(this.deps.clock.now()), inserted.expiresAt - now),
    );
    return inserted;
  }

  awaitOutcome(permissionId: string, signal?: AbortSignal): Promise<PermissionOutcome> {
    const current = this.deps.store.getPermission(permissionId);
    if (!current) return Promise.reject(new CcxError("not_found", `permission ${permissionId} not found`));
    if (current.status !== "pending") return Promise.resolve({ permission: current, output: hookOutputFor(current) });
    if (signal?.aborted) {
      const cancelled = this.cancel(permissionId, "hook_disconnected") ?? this.deps.store.getPermission(permissionId);
      const p = cancelled ?? current;
      return Promise.resolve({ permission: p, output: hookOutputFor(p) });
    }
    return new Promise<PermissionOutcome>((resolve) => {
      let set = this.waiters.get(permissionId);
      if (!set) {
        set = new Set();
        this.waiters.set(permissionId, set);
      }
      this.waiterThread.set(permissionId, current.threadId);
      const onAbort = () => {
        // Terminal No/Esc SIGTERMs the hook (D16), or Claude Code's 600 s timeout fired.
        if (!this.cancel(permissionId, "hook_disconnected")) {
          // Already settled by someone else: this waiter still has to go.
          this.dropWaiter(permissionId, waiter);
          const p = this.deps.store.getPermission(permissionId) ?? current;
          resolve({ permission: p, output: hookOutputFor(p) });
        }
      };
      const waiter: Waiter = (outcome) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      set.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  decide(
    permissionId: string,
    req: PermissionDecisionRequest,
    by: PermissionDecidedBy = "local",
    actor?: AuditActor,
  ): PermissionRequest {
    const who: AuditActor = actor ?? { credential: "local", listener: by === "remote" ? "remote" : "local" };
    const current = this.deps.store.getPermission(permissionId);
    if (!current) throw new CcxError("not_found", `permission ${permissionId} not found`);
    if (current.threadId !== req.threadId || current.inputDigest !== req.inputDigest) {
      this.audit("permission.decision_rejected", current, who, { reason: "mismatch", decision: req.decision });
      throw new CcxError("conflict", "threadId or inputDigest does not match this permission request");
    }
    const now = this.deps.clock.now();
    if (current.status === "pending" && current.expiresAt <= now) {
      this.settle(permissionId, { status: "expired", decidedBy: "daemon" }, {});
      throw new CcxError("gone", "permission request expired; answer in the terminal");
    }
    if (current.status === "pending" && !this.hasWaiter(permissionId)) {
      // 0002 D15: the decision can only travel through an open hook connection.
      this.settle(permissionId, { status: "cancelled", decidedBy: "terminal" }, { reason: "hook_disconnected" });
      throw new CcxError("gone", "the permission hook is no longer waiting; answer in the terminal");
    }
    // Before anything is settled: a refused answer leaves the question open.
    const input = returnedInput(current, req);
    const settle: PermissionSettle =
      req.decision === "allow"
        ? { status: "allowed", decidedBy: by }
        : {
            status: "denied",
            decidedBy: by,
            ...(req.message ? { message: sanitizeText(req.message, DENY_MESSAGE_MAX) } : {}),
          };
    const res = this.deps.store.settlePermission(permissionId, settle, {
      threadId: req.threadId,
      inputDigest: req.inputDigest,
      now,
    });
    if (res.ok) {
      const latencyMs = now - res.permission.createdAt;
      this.afterSettle(res.permission, who, { decision: req.decision, latencyMs }, "decided", input);
      this.leaveNeedsInput(res.permission.threadId);
      return res.permission;
    }
    if (res.reason === "not_found") throw new CcxError("not_found", `permission ${permissionId} not found`);
    if (res.reason === "mismatch") {
      throw new CcxError("conflict", "threadId or inputDigest does not match this permission request");
    }
    if (res.reason === "expired") {
      this.settle(permissionId, { status: "expired", decidedBy: "daemon" }, {});
      throw new CcxError("gone", "permission request expired; answer in the terminal");
    }
    const status = res.permission.status;
    if (status === "allowed" || status === "denied") throw new CcxError("conflict", `permission already ${status}`);
    throw new CcxError("gone", `permission request ${status}`);
  }

  cancel(permissionId: string, reason: PermissionCancelReason): PermissionRequest | undefined {
    const settled = this.settle(permissionId, { status: "cancelled", decidedBy: decidedByFor(reason) }, { reason });
    if (settled && reason === "hook_disconnected") this.leaveNeedsInput(settled.threadId);
    return settled;
  }

  cancelForSession(sessionId: string, reason: PermissionCancelReason, match?: CancelMatch): PermissionRequest[] {
    const out: PermissionRequest[] = [];
    for (const p of this.deps.store.listPermissions({ sessionId, status: ["pending"] })) {
      if (match?.toolName !== undefined && p.toolName !== match.toolName) continue;
      if (match?.inputDigest !== undefined && p.inputDigest !== match.inputDigest) continue;
      if (match?.except && p.toolName === match.except.toolName && p.inputDigest === match.except.inputDigest) continue;
      if (match?.agentId !== undefined && (this.agentOf.get(p.id) ?? null) !== match.agentId) continue;
      const settled = this.settle(p.id, { status: "cancelled", decidedBy: decidedByFor(reason) }, { reason });
      if (settled) out.push(settled);
    }
    return out;
  }

  expireDue(now: number): PermissionRequest[] {
    const out: PermissionRequest[] = [];
    for (const p of this.deps.store.listPermissions({ status: ["pending"], expiresBefore: now })) {
      const settled = this.settle(p.id, { status: "expired", decidedBy: "daemon" }, {}, now);
      if (settled) out.push(settled);
    }
    return out;
  }

  /**
   * Recovery: records left `pending` by a previous daemon run can never be delivered (their hook
   * connections died with that process), so they all expire now, whatever their expiresAt.
   */
  abandonPending(): PermissionRequest[] {
    const out: PermissionRequest[] = [];
    for (const p of this.deps.store.listPermissions({ status: ["pending"] })) {
      if (this.hasWaiter(p.id)) continue;
      const settled = this.settle(p.id, { status: "expired", decidedBy: "daemon" }, { reason: "daemon_restarted" });
      if (settled) out.push(settled);
    }
    return out;
  }

  notePreToolUse(sessionId: string, toolUseId: string, toolName: string, toolInput: Record<string, unknown>): void {
    const digest = inputDigest(toolInput);
    const now = this.deps.clock.now();
    // A PreToolUse that arrives after its PermissionRequest (separate hook processes) fills it in late.
    const late = this.deps.store
      .listPermissions({ sessionId, status: ["pending"] })
      .filter((p) => p.toolName === toolName && p.inputDigest === digest && p.toolUseId === undefined)
      .at(-1);
    if (late) {
      const updated = this.deps.store.updatePermission(late.id, { toolUseId });
      this.deps.bus.publish("permission.updated", { permission: updated }, updated.threadId);
      return;
    }
    const key = `${sessionId}\0${toolName}\0${digest}`;
    this.toolUses.delete(key);
    this.toolUses.set(key, { toolUseId, at: now });
    while (this.toolUses.size > MAX_REMEMBERED_TOOL_USES) {
      const oldest = this.toolUses.keys().next().value;
      if (oldest === undefined) break;
      this.toolUses.delete(oldest);
    }
  }

  pendingCount(threadId: string): number {
    return this.deps.store.listPermissions({ threadId, status: ["pending"] }).length;
  }

  /** Stop timers and the bus subscription (daemon shutdown, tests). Waiting hooks get `{}`. */
  dispose(): void {
    this.unsubscribe();
    for (const handle of this.timers.values()) this.timerApi.clear(handle);
    this.timers.clear();
    for (const id of [...this.waiters.keys()]) {
      const p = this.deps.store.getPermission(id);
      if (p) this.resolveWaiters(id, { permission: p, output: { ...NO_PERMISSION_DECISION } });
    }
  }

  // -- internals --------------------------------------------------------------------------------

  private hasWaiter(id: string): boolean {
    return (this.waiters.get(id)?.size ?? 0) > 0;
  }

  private dropWaiter(id: string, waiter: Waiter): void {
    const set = this.waiters.get(id);
    set?.delete(waiter);
    if (set && set.size === 0) {
      this.waiters.delete(id);
      this.waiterThread.delete(id);
    }
  }

  private takeToolUse(sessionId: string, toolName: string, digest: string, now: number): string | undefined {
    const key = `${sessionId}\0${toolName}\0${digest}`;
    const hit = this.toolUses.get(key);
    if (!hit) return undefined;
    this.toolUses.delete(key);
    return now - hit.at <= this.ttl ? hit.toolUseId : undefined;
  }

  /** Non-decision transitions (cancel, expire). undefined when the record was not pending. */
  private settle(
    id: string,
    settle: PermissionSettle,
    extra: Record<string, unknown>,
    now = this.deps.clock.now(),
  ): PermissionRequest | undefined {
    const res = this.deps.store.settlePermission(id, settle, { now });
    if (!res.ok) return undefined;
    const kind = settle.status === "expired" ? "expired" : "cancelled";
    this.afterSettle(
      res.permission,
      { credential: "daemon" },
      { ...extra, latencyMs: now - res.permission.createdAt },
      kind,
    );
    return res.permission;
  }

  private afterSettle(
    permission: PermissionRequest,
    actor: AuditActor,
    extra: Record<string, unknown>,
    kind: "decided" | "expired" | "cancelled" = "decided",
    input?: Record<string, unknown>,
  ): void {
    const timer = this.timers.get(permission.id);
    if (timer !== undefined) this.timerApi.clear(timer);
    this.timers.delete(permission.id);
    this.agentOf.delete(permission.id);
    this.resolveWaiters(permission.id, { permission, output: hookOutputFor(permission, input) });
    this.deps.bus.publish("permission.resolved", { permission }, permission.threadId);
    this.audit(`permission.${kind}`, permission, actor, extra);
    firePush(() => this.pusher.permissionResolved(permission), this.deps.log);
  }

  private resolveWaiters(id: string, outcome: PermissionOutcome): void {
    const set = this.waiters.get(id);
    this.waiters.delete(id);
    this.waiterThread.delete(id);
    if (!set) return;
    for (const w of set) w(outcome);
  }

  private releaseThread(threadId: string): void {
    for (const [id, tid] of [...this.waiterThread]) {
      if (tid !== threadId) continue;
      const timer = this.timers.get(id);
      if (timer !== undefined) this.timerApi.clear(timer);
      this.timers.delete(id);
      this.agentOf.delete(id);
      const set = this.waiters.get(id);
      this.waiters.delete(id);
      this.waiterThread.delete(id);
      this.deps.audit?.write({ kind: "permission.cancelled", threadId, permissionId: id, reason: "thread_deleted" });
      for (const w of set ?? []) {
        // The row is gone; the hook only needs "no decision".
        w({
          permission: {
            id,
            threadId,
            toolName: "",
            toolInput: {},
            inputDigest: "0".repeat(64),
            createdAt: 0,
            expiresAt: 0,
            status: "cancelled",
          },
          output: { ...NO_PERMISSION_DECISION },
        });
      }
    }
  }

  /** needs_input → working once nothing is pending (decision delivered, or terminal No/Esc). */
  private leaveNeedsInput(threadId: string): void {
    const threads = this.deps.threads;
    if (!threads) return;
    const thread = this.deps.store.getThread(threadId);
    if (thread?.status !== "needs_input") return;
    if (this.pendingCount(threadId) > 0) return;
    threads.setStatus(threadId, "working");
  }

  private audit(kind: string, p: PermissionRequest, actor: AuditActor, extra: Record<string, unknown> = {}): void {
    this.deps.audit?.write({
      kind,
      actor,
      threadId: p.threadId,
      permissionId: p.id,
      ...(p.sessionId ? { sessionId: p.sessionId } : {}),
      toolName: p.toolName,
      inputDigest: p.inputDigest,
      ...(p.summary ? { summary: redact(p.summary).slice(0, SUMMARY_MAX) } : {}),
      status: p.status,
      ...(p.decidedBy ? { decidedBy: p.decidedBy } : {}),
      // The deny message is free text from a client: record only that one was sent.
      ...(p.message ? { messageLength: p.message.length } : {}),
      ...extra,
    });
  }
}

export function createPermissionBroker(deps: PermissionBrokerDeps): DaemonPermissionBroker {
  return new DaemonPermissionBroker(deps);
}
