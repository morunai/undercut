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
  const head = async (stream: ReadableStream<Uint8Array>, max: number) => {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
      bytes += chunk.length;
      if (bytes < max) continue;
      cut = true;
      proc.kill("SIGKILL");
      break;
    }
    return text;
  };
  try {
    const [stdout, stderr, code] = await Promise.all([
      opts.maxBytes === undefined
        ? new Response(proc.stdout as ReadableStream).text()
        : head(proc.stdout as ReadableStream<Uint8Array>, opts.maxBytes),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    if (timedOut) throw new CcxError("internal", `${argv[0]} ${argv[1] ?? ""} timed out`.trim());
    return { code, stdout, stderr, ...(cut ? { cut } : {}) };
  } finally {
    clearTimeout(timer);
  }
}
