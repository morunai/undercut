/**
 * SPEC §4.6 / D29: never start N claude processes at once. Releases go through one queue and successive
 * placeholders that actually start claude are at least `intervalMs` apart (each claude plus its MCP servers
 * costs ~370–520 MB and a burst of starts competes for CPU, ADR 0001 Q15). A release that found nothing to
 * release (already running) does not delay the next one.
 */
export interface Releasable {
  // biome-ignore lint/suspicious/noConfusingVoidType: TmuxServerControl.release resolves void.
  release(name: string): Promise<boolean | void>;
  /** Preferred when present (CliTmuxServer): tells whether a placeholder was actually released. */
  tryRelease?(name: string): Promise<boolean>;
}

export class StaggeredReleaser {
  private tail: Promise<unknown> = Promise.resolve();
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly tmux: Releasable,
    private readonly intervalMs = 1000,
    private readonly now: () => number = () => performance.now(),
    private readonly sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
  ) {}

  /** Queue a release; resolves true when the placeholder was released by this call. */
  release(name: string): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const wait = this.lastAt + this.intervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
      const released = this.tmux.tryRelease
        ? await this.tmux.tryRelease(name)
        : (await this.tmux.release(name)) !== false;
      if (released) this.lastAt = this.now();
      return released;
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
