/** What every `ccx` command gets: output sinks plus injectable process dependencies (for tests). */
import type { EnvSource } from "../config";
import type { DaemonClient, FetchLike } from "./client";

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Minimal WebSocket surface `ccx watch` needs (Bun's global WebSocket satisfies it). */
export interface WsLike {
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  close(code?: number, reason?: string): void;
}
export type WsFactory = (url: string, headers: Record<string, string>) => WsLike;

export interface DaemonRunOptions {
  env: EnvSource;
  io: CliIO;
  signal?: AbortSignal;
}
/** Runs the daemon in the foreground until stopped; resolves with the exit code. */
export type DaemonRunner = (opts: DaemonRunOptions) => Promise<number>;

export interface CliDeps {
  env: EnvSource;
  cwd: string;
  fetch: FetchLike;
  ws: WsFactory;
  /** `ccx daemon`. Undefined until the daemon entry is wired (integration). */
  runDaemon?: DaemonRunner;
  /** Ask a yes/no question (TTY only); undefined = non-interactive, never ask. */
  confirm?: (question: string) => Promise<boolean>;
  /** Aborting stops long-running commands (`watch`, `daemon`). */
  signal?: AbortSignal;
}

export interface CliContext extends CliDeps {
  io: CliIO;
  /** Lazily built so `help`/`token` work without a token or a daemon. */
  client(): DaemonClient;
}
