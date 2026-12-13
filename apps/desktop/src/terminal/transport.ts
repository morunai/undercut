/**
 * How a terminal pane talks to a thread's tmux window (SPEC §2, ADR 0001 D31/D32).
 *
 * One session per terminal pane = one grouped tmux view session on the daemon. Switching the pane to another
 * thread is `select(threadId)` (tmux `select-window` on the view session, which also releases a dormant
 * window); the terminal never remounts (patterns §3). Detaching (dispose) never kills the tmux window:
 * `claude` keeps running (SPEC §4.6).
 */
export interface TerminalTransport {
  /** `threadId`: a thread id, or a lane id for the lane's shell window (ADR 0003). */
  attach(threadId: string, size: TerminalSize): TerminalSession;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

/**
 * - `attaching`: socket opening / view session being created
 * - `ready`: bytes flow
 * - `exited`: the attach client ended (`code`), e.g. the view session was destroyed
 * - `detached`: bridge or daemon unreachable; the session keeps running in tmux
 */
export type TerminalStatus =
  | { state: "attaching" }
  | { state: "ready"; threadId: string }
  | { state: "exited"; code?: number }
  | { state: "detached"; message?: string };

export interface TerminalSession {
  /** Bytes from the PTY (already-encoded terminal output). Returns an unsubscribe function. */
  onData(listener: (bytes: Uint8Array) => void): () => void;
  onStatus(listener: (status: TerminalStatus) => void): () => void;
  /** Keystrokes from xterm.js, forwarded to the PTY. */
  write(data: string): void;
  resize(size: TerminalSize): void;
  /** Show another thread's (or lane shell's) window in this pane (tab switch). */
  select(threadId: string): void;
  /** Detach the client. The tmux window and its `claude` process keep running. */
  dispose(): void;
}
