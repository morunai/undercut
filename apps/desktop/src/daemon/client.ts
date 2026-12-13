import type {
  CreateProjectRequest,
  CreateThreadRequest,
  DeleteThreadResponse,
  Event,
  ForkThreadRequest,
  LaneShellResponse,
  PermissionDecision,
  PermissionRequest,
  Project,
  PromptRequest,
  PromptResponse,
  StateSnapshot,
  Thread,
  TranscriptPage,
  UpdateThreadRequest,
} from "@ccx/protocol";

/** The daemon state the UI renders: exactly `GET /v1/state` (and the `snapshot` event). */
export type DaemonState = StateSnapshot;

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
  /** Epoch ms when the connection was lost (drives "as of …" and the escalation timer). */
  since?: number;
  error?: string;
}

export type Unsubscribe = () => void;

export interface TranscriptQuery {
  /** Claude agent id (`Agent.agentId`) for a subagent transcript; absent = main session. */
  agentId?: string;
  sessionId?: string;
  cursor?: string;
  limit?: number;
}

/**
 * Everything the desktop UI needs from the daemon (SPEC §4.7 as amended, packages/protocol ROUTES).
 * The UI depends only on this interface; `MockDaemonClient` and `HttpDaemonClient` implement it.
 */
export interface DaemonClient {
  /** "mock" or "live", shown in the sidebar footer. */
  readonly kind: "mock" | "live";
  /** `GET /v1/state` */
  getState(): Promise<DaemonState>;
  /** `WS /v1/events` — returns an unsubscribe function. */
  subscribe(onEvent: (event: Event) => void): Unsubscribe;
  /** Connection lifecycle (drives the daemon-down / reconnecting banner). */
  connection(): ConnectionState;
  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe;
  /** Ask the client to retry now instead of waiting for backoff. */
  reconnect(): void;

  /**
   * `POST /v1/projects`: register a git repository, or a workspace folder whose children are git repositories
   * (ADR 0003; the daemon decides the kind). Registering a known path returns the existing project.
   */
  createProject(req: CreateProjectRequest): Promise<Project>;
  /** `POST /v1/threads` */
  createThread(req: CreateThreadRequest): Promise<Thread>;
  /** `POST /v1/threads/:id/fork` */
  fork(threadId: string, req?: ForkThreadRequest): Promise<Thread>;
  /** `PATCH /v1/threads/:id` (pin, done, rename). */
  updateThread(threadId: string, req: UpdateThreadRequest): Promise<Thread>;
  /** `POST /v1/threads/:id/open`: restart an exited claude (Resume). Dormant windows are released by the PTY. */
  openThread(threadId: string): Promise<void>;
  /** `POST /v1/threads/:id/trust`: the human answers "trust this folder" (Q12, never automatic). */
  trustThread(threadId: string): Promise<void>;
  /** `POST /v1/threads/:id/adopt[?force=true]`: "Move into ccx" — resume an outside session in a ccx window. */
  adoptThread(threadId: string, force?: boolean): Promise<void>;
  /** `POST /v1/threads/:id/prompt` — gated bracketed paste into the TUI. */
  prompt(threadId: string, req: PromptRequest): Promise<PromptResponse>;
  /** `DELETE /v1/threads/:id[?force=true]` */
  deleteThread(threadId: string, opts?: { force?: boolean }): Promise<DeleteThreadResponse>;
  /**
   * `POST /v1/permissions/:id`, bound to id + threadId + inputDigest (ADR 0002 D15). The desktop UI does not
   * offer a permission card (patterns §11: answer in the TUI); kept for completeness and tests.
   */
  decidePermission(
    permission: PermissionRequest,
    decision: PermissionDecision,
    message?: string,
  ): Promise<PermissionRequest>;
  /** `GET /v1/threads/:id/transcript`; live updates arrive as `transcript.appended` events. */
  getTranscript(threadId: string, query?: TranscriptQuery): Promise<TranscriptPage>;
  /**
   * `POST /v1/lanes/:id/shell`: make sure the lane's shell window (the user's `$SHELL`, not claude) exists. The
   * terminal then attaches with `WS /v1/lanes/:id/pty` (or `select` with the lane id).
   */
  openLaneShell(laneId: string): Promise<LaneShellResponse>;
}
