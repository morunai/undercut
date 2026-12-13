import type {
  CreateThreadRequest,
  DaemonEvent,
  DaemonState,
  ForkThreadRequest,
  NormalizedMessage,
  PermissionDecision,
  Thread,
} from "@/protocol/types";

/**
 * Connection to the daemon as seen by the UI.
 * - `connecting`: first attempt, nothing loaded yet
 * - `open`: snapshot loaded and event stream live
 * - `reconnecting`: we had a connection and lost it; retrying with backoff
 * - `down`: daemon unreachable (retry still scheduled, but surfaced as an error)
 */
export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "down";

export interface ConnectionState {
  status: ConnectionStatus;
  /** Consecutive failed attempts since the last successful connection. */
  attempt: number;
  /** Epoch ms of the next scheduled retry, if any. */
  nextRetryAt?: number;
  error?: string;
}

export type Unsubscribe = () => void;

/**
 * Everything the desktop UI needs from the daemon (SPEC §4.7).
 * The UI depends only on this interface; `MockDaemonClient` and `WsDaemonClient` implement it.
 */
export interface DaemonClient {
  /** `GET /v1/state` */
  getState(): Promise<DaemonState>;
  /** `WS /v1/events` — returns an unsubscribe function. */
  subscribe(onEvent: (event: DaemonEvent) => void): Unsubscribe;
  /** Connection lifecycle (drives the daemon-down / reconnecting banner). */
  connection(): ConnectionState;
  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe;
  /** Ask the client to retry now instead of waiting for backoff. */
  reconnect(): void;

  /** `POST /v1/threads` */
  createThread(req: CreateThreadRequest): Promise<Thread>;
  /** `POST /v1/threads/:id/fork` */
  fork(threadId: string, req?: ForkThreadRequest): Promise<Thread>;
  /** `POST /v1/threads/:id/prompt` — delivered to the TUI via `tmux send-keys`. */
  prompt(threadId: string, text: string): Promise<void>;
  /** `DELETE /v1/threads/:id` */
  deleteThread(threadId: string): Promise<void>;
  /** `POST /v1/permissions/:id` */
  resolvePermission(permissionId: string, decision: PermissionDecision): Promise<void>;

  /**
   * Normalized transcript of one subagent (rendered read-only beside the terminal).
   * PROPOSED endpoint: `GET /v1/agents/:id/transcript`; live updates arrive as `agent.message` events.
   */
  getAgentTranscript(agentId: string): Promise<NormalizedMessage[]>;
}
