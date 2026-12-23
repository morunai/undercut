/** Minimal subprocess runner shared by the tmux and git adapters: argv arrays only, never a shell. */
import { CcxError } from "../errors";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout was cut at `maxBytes` and the process killed. */
  cut?: true;
}

export interface ExecOptions {
  stdin?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Kill the process after this many ms (default EXEC_TIMEOUT_MS) and throw CcxError("internal"). */
  timeoutMs?: number;
  /** Stop reading stdout after about this many bytes (default: all of it). */
  maxBytes?: number;
}

/**
 * Default subprocess deadline. tmux/git calls run under per-thread locks, so a hung process (an
 * unresponsive tmux server, a git lock prompt) must fail the request instead of wedging the thread.
 * Generous enough for `git worktree add` checking out a large repository.
 */
export const EXEC_TIMEOUT_MS = 120_000;

/** How long pipes may stay silent after the process ended before they count as left open by another one. */
const LEFT_OPEN_MS = 500;

export async function exec(argv: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...argv], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    throw new CcxError("internal", `failed to run ${argv[0]}: ${(err as Error).message}`, { cause: err });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs ?? EXEC_TIMEOUT_MS);
  let cut: true | undefined;
  let read = 0;
  /** What a stream said so far; `done` when it ended or was cut. */
  const collect = (stream: ReadableStream<Uint8Array>, max = Number.POSITIVE_INFINITY) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const out = { text: "", done: Promise.resolve(), stop: () => void reader.cancel().catch(() => {}) };
    out.done = (async () => {
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.text += decoder.decode(value, { stream: true });
        bytes += value.length;
        read += value.length;
        if (bytes < max) continue;
        cut = true;
        proc.kill("SIGKILL");
        out.stop();
        break;
      }
      out.text += decoder.decode();
    })();
    return out;
  };
  const stdout = collect(proc.stdout as ReadableStream<Uint8Array>, opts.maxBytes);
  const stderr = collect(proc.stderr as ReadableStream<Uint8Array>);
  try {
    const ended = Promise.all([stdout.done, stderr.done]);
    ended.catch(() => {});
    const code = await proc.exited;
    if (timedOut) throw new CcxError("internal", `${argv[0]} ${argv[1] ?? ""} timed out`.trim());
    // A process it left in the background may hold the pipes open for ever (a git hook's `npm install &`): once
    // nothing more comes, what was read is the answer.
    for (let before = -1; before !== read && !timedOut; ) {
      before = read;
      if (await Promise.race([ended.then(() => true), Bun.sleep(LEFT_OPEN_MS).then(() => false)])) break;
    }
    return { code, stdout: stdout.text, stderr: stderr.text, ...(cut ? { cut } : {}) };
  } finally {
    clearTimeout(timer);
    stdout.stop();
    stderr.stop();
  }
}
