/** Waiting for processes to end, and making them. */

export interface Signals {
  alive(pid: number): boolean;
  kill(pid: number): void;
}

const system: Signals = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  kill(pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It ended meanwhile.
    }
  },
};

export const isAlive = system.alive;

/**
 * Whether all of `pids` are gone: those that still run after `waitMs` are killed and get another second. They are looked
 * at without a pause from the start, so a pid that is still alive belongs to the process it belonged to then.
 */
export async function ended(pids: readonly number[], waitMs: number, signals: Signals = system): Promise<boolean> {
  let left = pids.filter(signals.alive);
  const gone = async (ms: number) => {
    for (const until = Date.now() + ms; left.length > 0 && Date.now() < until; await Bun.sleep(30)) {
      left = left.filter(signals.alive);
    }
    return left.length === 0;
  };
  if (await gone(waitMs)) return true;
  for (const pid of left) signals.kill(pid);
  return gone(1000);
}
