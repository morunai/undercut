/**
 * How a terminal pane talks to a thread's tmux window (SPEC §2, §5).
 *
 * TODO(M0): PTY bridge to `tmux attach -t ccx:<thread>` — either a Tauri command that owns a
 * PTY and streams over a Tauri channel, or a daemon WebSocket endpoint. Both fit this interface.
 * Detaching (dispose) must never kill the tmux window: `claude` keeps running (SPEC §4.6).
 */
export interface TerminalTransport {
  attach(threadId: string, size: TerminalSize): TerminalSession;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalSession {
  /** Bytes from the PTY (already-encoded terminal output). Returns an unsubscribe function. */
  onData(listener: (bytes: Uint8Array) => void): () => void;
  /** Keystrokes from xterm.js, forwarded to the PTY. */
  write(data: string): void;
  resize(size: TerminalSize): void;
  /** Detach the client. The tmux window and its `claude` process keep running. */
  dispose(): void;
}
