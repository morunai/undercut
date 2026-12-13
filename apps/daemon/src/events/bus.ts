import type { EventOf, EventPayload } from "@ccx/protocol";
import { systemClock } from "../clock";
import type { BusEvent, BusEventType, Clock, EventBus, Unsubscribe } from "../interfaces";

export interface EventBusOptions {
  clock?: Clock;
  /** Events kept for `since()` replay (WS reconnects, `ccx watch`). Default 1000. */
  bufferSize?: number;
  /** Called when a listener throws; the event still reaches every other listener. */
  onListenerError?: (err: unknown, event: BusEvent) => void;
}

/** Synchronous, typed, in-process event bus with a bounded replay buffer. */
export class InMemoryEventBus implements EventBus {
  private seq = 0;
  private readonly buffer: BusEvent[] = [];
  private readonly listeners = new Set<(event: BusEvent) => void>();
  private readonly clock: Clock;
  private readonly bufferSize: number;
  private readonly onListenerError: (err: unknown, event: BusEvent) => void;

  constructor(opts: EventBusOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.bufferSize = Math.max(0, opts.bufferSize ?? 1000);
    this.onListenerError =
      opts.onListenerError ??
      ((err, event) => console.error(`event listener failed on ${event.type}#${event.seq}`, err));
  }

  get lastSeq(): number {
    return this.seq;
  }

  publish<T extends BusEventType>(type: T, payload: EventPayload<T>, threadId?: string): EventOf<T> {
    const base = { type, seq: ++this.seq, ts: this.clock.now() };
    const event = (threadId === undefined
      ? { ...base, payload }
      : { ...base, threadId, payload }) as unknown as EventOf<T> & BusEvent;
    this.buffer.push(event);
    if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
    // Snapshot the listener set so (un)subscribing during delivery affects only later events.
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        this.onListenerError(err, event);
      }
    }
    return event;
  }

  subscribe(listener: (event: BusEvent) => void): Unsubscribe {
    // Wrap so the same function can be subscribed twice and unsubscribed independently.
    const entry = (event: BusEvent) => listener(event);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  on<T extends BusEventType>(type: T, listener: (event: EventOf<T>) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === type) listener(event as EventOf<T>);
    });
  }

  since(seq: number): BusEvent[] | undefined {
    if (!Number.isInteger(seq) || seq < 0 || seq > this.seq) return undefined;
    if (seq === this.seq) return [];
    const oldest = this.buffer[0]?.seq;
    if (oldest === undefined || oldest > seq + 1) return undefined;
    return this.buffer.slice(seq + 1 - oldest);
  }
}
