/**
 * PtyBridge (ADR 0001 D31, D32): one terminal pane in the app = one grouped tmux view session
 * (`ccx-view-<clientId>`) + one `tmux attach-session` client running in a Bun PTY
 * (`Bun.spawn(argv, { terminal: { cols, rows, data } })`, TERM=xterm-256color, no TMUX). No native addon,
 * never node-pty.
 *
 * - The view is created with the thread's window selected; the session-window-changed / client-attached hooks
 *   release a lazy placeholder exactly once (D29.5). Tab switches are select-window on the view.
 * - `destroy-unattached on` is set only after tmux lists the client (set earlier, tmux kills the view at once).
 * - close() kills the attach client and the view; claude and its window keep running (SPEC §4.6).
 * - Roles (QA P1 #4): a `viewer` attaches with tmux's `ignore-size` client flag, so a phone watching never shrinks the
 *   Mac's terminal; a `primary` client's size sets the window size (tmux `window-size latest` among primaries).
 *   setRole() flips the flag live (`refresh-client -f [!]ignore-size`): size control handed over.
 * - Output goes through an OutputPacer (pacing.ts): chunks are joined into frames and a flood suspends the client
 *   tty's output frame by frame (`tcflow` through bun:ffi, libSystem only), so tmux skips redraws it can't deliver.
 */
import { randomBytes } from "node:crypto";
import { CcxError } from "../errors";
import type { PtyBridge, PtyRole, PtySession, PtySize, TmuxViewSessions } from "../interfaces";
import { OutputPacer, type TtyFlow, ttyFlow } from "./pacing";

/** What the bridge needs from the tmux track (CliTmuxServer provides all of it). */
export interface PtyTmux
  extends Pick<
    TmuxViewSessions,
    "createView" | "markAttached" | "selectWindow" | "killView" | "attachArgv" | "setIgnoreSize" | "setLineScroll"
  > {
  /** Clients attached to a view (to know when destroy-unattached is safe). Without it: a fixed delay. */
  viewClients?(view: string): Promise<number>;
  /** Env for the attach client; default process.env minus TMUX/TMUX_PANE, TERM=xterm-256color. */
  attachEnv?(): Record<string, string>;
  /** The tty of the client attached to a view (`/dev/ttysNNN`), for output pacing. Without it: no pacing. */
  viewClientTty?(view: string): Promise<string | undefined>;
}

/** Minimal process surface (Bun.Subprocess with a terminal). */
export interface PtyProcess {
  readonly terminal?: {
    write(data: string | Uint8Array): number;
    resize(cols: number, rows: number): void;
    close(): void;
  };
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type PtySpawn = (
  argv: readonly string[],
  opts: { env: Record<string, string>; size: PtySize; onData: (chunk: Uint8Array) => void },
) => PtyProcess;

export interface PtyBridgeDeps {
  tmux: PtyTmux;
  /** Thread id → tmux window name (Thread.tmuxWindow). Throws CcxError("not_found") for unknown threads. */
  resolveWindow(threadId: string): string;
  /**
   * Called before a thread is shown (open and select): e.g. ThreadService.openThread to restart an exited
   * claude or re-run a pending fork. Errors are logged, never fatal: the terminal still attaches.
   */
  onOpen?(threadId: string): Promise<void>;
  /** Default: Bun.spawn with the terminal option. */
  spawn?: PtySpawn;
  /** How long to wait for tmux to list the attached client. Default 5000 ms. */
  attachTimeoutMs?: number;
  /** Output flow control of a client tty (flood pacing). Default: `tcflow` on macOS; tests inject a fake. */
  ttyFlow?(path: string): TtyFlow | undefined;
  log?(message: string, err?: unknown): void;
}

/** Bounds of PtySize (protocol PtyClientMessage: 1…1000). */
export function clampSize(size: PtySize): PtySize {
  const c = (n: number, d: number) => (Number.isFinite(n) ? Math.min(1000, Math.max(1, Math.floor(n))) : d);
  return { cols: c(size.cols, 80), rows: c(size.rows, 24) };
}

const bunSpawn: PtySpawn = (argv, opts) =>
  Bun.spawn([...argv], {
    env: opts.env,
    terminal: {
      cols: opts.size.cols,
      rows: opts.size.rows,
      name: "xterm-256color",
      data: (_t, chunk) => opts.onData(chunk),
    },
  }) as unknown as PtyProcess;

function defaultAttachEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "TMUX" && k !== "TMUX_PANE") env[k] = v;
  }
  return { ...env, TERM: "xterm-256color" };
}

export class TmuxPtyBridge implements PtyBridge {
  private readonly sessions = new Set<TmuxPtySession>();

  constructor(private readonly deps: PtyBridgeDeps) {}

  /** Open sessions (tests, diagnostics). */
  get size(): number {
    return this.sessions.size;
  }

  /** Open sessions (size control, diagnostics). */
  list(): PtySession[] {
    return [...this.sessions];
  }

  async open(
    threadId: string,
    rawSize: PtySize,
    onData: (chunk: Uint8Array) => void,
    opts: { role?: PtyRole; lineScroll?: boolean; noOpen?: boolean } = {},
  ): Promise<PtySession> {
    const { tmux } = this.deps;
    const size = clampSize(rawSize);
    const role: PtyRole = opts.role ?? "primary";
    const window = this.deps.resolveWindow(threadId);
    // noOpen: what ended stays ended; the view shows its last screen.
    if (!opts.noOpen) await this.notifyOpen(threadId);
    const clientId = `pty-${randomBytes(6).toString("hex")}`;
    const view = await tmux.createView(clientId, window);
    const pacer = new OutputPacer(onData);
    let proc: PtyProcess;
    try {
      proc = (this.deps.spawn ?? bunSpawn)(tmux.attachArgv(view, { ignoreSize: role === "viewer" }), {
        env: tmux.attachEnv?.() ?? defaultAttachEnv(),
        size,
        onData: (chunk) => pacer.data(chunk),
      });
    } catch (err) {
      pacer.close();
      await tmux.killView(view).catch(() => false);
      throw new CcxError("internal", `could not start tmux attach: ${(err as Error).message}`, { cause: err });
    }
    const session = new TmuxPtySession(clientId, view, threadId, proc, this, role, size, pacer);
    this.sessions.add(session);
    try {
      await this.awaitAttached(view, proc);
      await tmux.markAttached(view);
      if (opts.lineScroll && tmux.setLineScroll) {
        // Without it the client keeps to five lines per report: no reason to lose the terminal.
        session.lineScroll = await tmux.setLineScroll(view).then(
          () => true,
          (err) => {
            this.deps.log?.(`pty: line scroll for ${view} failed`, err);
            return false;
          },
        );
      }
      const tty = await tmux.viewClientTty?.(view).catch(() => undefined);
      if (tty) pacer.setFlow((this.deps.ttyFlow ?? ttyFlow)(tty));
    } catch (err) {
      await session.close();
      throw err;
    }
    return session;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.close()));
  }

  /** @internal */
  async notifyOpen(threadId: string): Promise<void> {
    if (!this.deps.onOpen) return;
    try {
      await this.deps.onOpen(threadId);
    } catch (err) {
      this.deps.log?.(`pty: opening thread ${threadId} failed`, err);
    }
  }

  /** @internal */
  windowOf(threadId: string): string {
    return this.deps.resolveWindow(threadId);
  }

  /** @internal */
  get tmux(): PtyTmux {
    return this.deps.tmux;
  }

  /** @internal */
  forget(session: TmuxPtySession): void {
    this.sessions.delete(session);
  }

  private async awaitAttached(view: string, proc: PtyProcess): Promise<void> {
    const { tmux } = this.deps;
    let exited = false;
    void proc.exited.then(() => {
      exited = true;
    });
    const deadline = performance.now() + (this.deps.attachTimeoutMs ?? 5000);
    for (;;) {
      if (exited) throw new CcxError("internal", `tmux attach to ${view} exited before attaching`);
      if (!tmux.viewClients) {
        await Bun.sleep(300);
        return;
      }
      if ((await tmux.viewClients(view)) > 0) return;
      if (performance.now() > deadline) throw new CcxError("internal", `tmux attach to ${view} timed out`);
      await Bun.sleep(20);
    }
  }
}

class TmuxPtySession implements PtySession {
  private _threadId: string;
  private _role: PtyRole;
  private _size: PtySize;
  private closing: Promise<void> | undefined;
  lineScroll = false;
  readonly exited: Promise<number | null>;

  constructor(
    readonly id: string,
    readonly viewSession: string,
    threadId: string,
    private readonly proc: PtyProcess,
    private readonly bridge: TmuxPtyBridge,
    role: PtyRole,
    size: PtySize,
    private readonly pacer: OutputPacer,
  ) {
    this._threadId = threadId;
    this._role = role;
    this._size = size;
    this.exited = proc.exited.then(
      (code) => code,
      () => null,
    );
    // The client ended on its own (C-b d, view killed, server gone): clean up the view too.
    void this.exited.then(() => this.close());
  }

  get threadId(): string {
    return this._threadId;
  }

  get role(): PtyRole {
    return this._role;
  }

  get size(): PtySize {
    return this._size;
  }

  async setRole(role: PtyRole): Promise<void> {
    if (this.closing) throw new CcxError("conflict", "terminal session is closed");
    if (role === this._role) return;
    if (!this.bridge.tmux.setIgnoreSize) throw new CcxError("not_implemented", "size control");
    await this.bridge.tmux.setIgnoreSize(this.viewSession, role === "viewer");
    this._role = role;
  }

  write(data: Uint8Array | string): void {
    if (this.closing) return;
    this.pacer.noteInput();
    this.proc.terminal?.write(data);
  }

  hold(on: boolean): void {
    this.pacer.hold(on);
  }

  resize(size: PtySize): void {
    if (this.closing) return;
    const { cols, rows } = clampSize(size);
    this._size = { cols, rows };
    this.proc.terminal?.resize(cols, rows);
  }

  async select(threadId: string): Promise<void> {
    if (this.closing) throw new CcxError("conflict", "terminal session is closed");
    const window = this.bridge.windowOf(threadId);
    await this.bridge.notifyOpen(threadId);
    await this.bridge.tmux.selectWindow(this.viewSession, window);
    this._threadId = threadId;
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      // Output already read still goes out; a suspended tty is released before the client is killed.
      this.pacer.close();
      try {
        this.proc.kill("SIGHUP");
      } catch {
        // already gone
      }
      await Promise.race([this.exited, Bun.sleep(2000)]);
      try {
        this.proc.terminal?.close();
      } catch {
        // already closed
      }
      await this.bridge.tmux.killView(this.viewSession).catch(() => false);
      this.bridge.forget(this);
    })();
    return this.closing;
  }
}
