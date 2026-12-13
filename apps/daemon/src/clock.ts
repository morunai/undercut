import type { Clock } from "./interfaces";

export const systemClock: Clock = { now: () => Date.now() };

/** Deterministic clock for tests. */
export class ManualClock implements Clock {
  constructor(private ms = 1_700_000_000_000) {}

  now(): number {
    return this.ms;
  }

  set(ms: number): void {
    this.ms = ms;
  }

  advance(ms: number): number {
    this.ms += ms;
    return this.ms;
  }
}
