/** CLI exit codes (sysexits.h where one fits). */
export const EXIT = {
  ok: 0,
  /** API error, unknown thread/project, unmerged branch, ... */
  error: 1,
  /** Command exists but is not wired yet. */
  notImplemented: 2,
  /** EX_USAGE: bad arguments. */
  usage: 64,
  /** EX_UNAVAILABLE: daemon not reachable / not initialised. */
  unavailable: 69,
} as const;

/** An error the CLI reports as `ccx: <message>` and turns into an exit code. Never carries the token. */
export class CliError extends Error {
  override readonly name = "CliError";

  constructor(
    message: string,
    readonly exitCode: number = EXIT.error,
    /** ErrorResponse code when the daemon answered non-2xx. */
    readonly apiCode?: string,
  ) {
    super(message);
  }
}
