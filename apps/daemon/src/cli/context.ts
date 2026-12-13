/** What every `ccx` command gets: output sinks plus injectable process dependencies (for tests). */
import type { EnvSource } from "../config";
import type { ExecLike } from "../install";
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
  /** Command runner for `ccx doctor` (claude/tmux/launchctl). Tests inject a fake; never a shell. */
  exec?: ExecLike;
  /** `ccx doctor` overrides (tests): uid, platform, Tailscale lookup. */
  uid?: number;
  platform?: NodeJS.Platform;
  tailscale?: () => Promise<string | undefined>;
  /** `ccx token rotate` signals the running daemon (SIGHUP). Tests inject a fake. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

export interface CliContext extends CliDeps {
  io: CliIO;
  /** Lazily built so `help`/`token` work without a token or a daemon. */
  client(): DaemonClient;
}
