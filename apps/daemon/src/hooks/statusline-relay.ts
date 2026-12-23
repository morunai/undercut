/**
 * Statusline samples on their way to the store and the clients. Claude Code runs its statusline command again and again
 * while it works, and many samples repeat the last one but for the durations in it. A sample that says something new is
 * stored and published at once. One that only repeats is held for up to REPEAT_MS, then the latest of them goes out:
 * clients show how old the figures are ("updated just now", "2m ago"), so `updatedAt` must move, but not every time.
 */
import type { Statusline } from "@ccx/protocol";
import type { EventBus, Store } from "../interfaces";
import { obj, type Payload } from "./payload";
import { parseStatusline, statuslineForClients } from "./statusline";

export const REPEAT_MS = 10_000;

export interface StatuslineRelayDeps {
  store: Pick<Store, "getStatusline" | "getThread" | "upsertStatusline">;
  bus: Pick<EventBus, "publish">;
  log?: (message: string, err?: unknown) => void;
}

interface Sent {
  /** What the published sample says, apart from times. */
  says: string;
  /** When the sample that was published last was taken. */
  at: number;
  /** Its latest repetition since. */
  held?: Statusline;
}

export class StatuslineRelay {
  private readonly sent = new Map<string, Sent>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly deps: StatuslineRelayDeps) {}

  /** A sample of `threadId` (an existing thread). */
  take(threadId: string, raw: Payload, now: number): void {
    const last = this.sent.get(threadId);
    const s = parseStatusline(threadId, raw, now, last?.held ?? this.deps.store.getStatusline(threadId));
    const says = content(s);
    if (last && last.says === says && now - last.at < REPEAT_MS && now >= last.at && !this.closed) {
      last.held = s;
      this.arm();
      return;
    }
    this.sent.set(threadId, { says, at: now });
    this.publish(s);
  }

  /** Store and publish what is held. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [threadId, { says, held }] of this.sent) {
      // Nothing came since the last flush, or the thread is gone: forgotten.
      this.sent.delete(threadId);
      if (!held) continue;
      try {
        if (!this.deps.store.getThread(threadId)) continue;
        this.sent.set(threadId, { says, at: held.updatedAt });
        this.publish(held);
      } catch (err) {
        this.deps.log?.("statusline not stored", err);
      }
    }
  }

  /** Shutdown: nothing is held any more. */
  close(): void {
    this.closed = true;
    this.flush();
  }

  private publish(s: Statusline): void {
    const statusline = this.deps.store.upsertStatusline(s);
    this.deps.bus.publish("statusline", { statusline: statuslineForClients(statusline) }, s.threadId);
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), REPEAT_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }
}

/** Everything in a sample but when it was taken and Claude Code's running totals of time. */
function content(s: Statusline): string {
  const { updatedAt: _at, raw, ...shown } = s;
  const cost = obj(raw, "cost");
  if (!cost) return JSON.stringify([shown, raw]);
  const { total_duration_ms: _total, total_api_duration_ms: _api, ...rest } = cost;
  return JSON.stringify([shown, { ...raw, cost: rest }]);
}
