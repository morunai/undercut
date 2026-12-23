/**
 * WS /v1/threads/:id/pty (ROUTES.pty) and WS /v1/lanes/:id/pty (ROUTES.lanePty, ADR 0003; `threadId` then holds
 * the lane id) ⇄ PtyBridge. Host/Origin guards, the Tailscale whois check (remote listener) and authentication happen
 * in the server before the upgrade, on both listeners (DECISIONS-2026-12-13 "PTY over Tailscale"); this handler only
 * sees authorized sockets.
 *
 * Frames: binary = raw terminal bytes (both directions); text = PtyClientMessage (`resize`, `select`) from the
 * client and PtyServerMessage (`ready`, `selected`, `exit`, `error`, `role`) from the daemon. Closing the socket
 * closes the view session; tmux and claude keep running.
 *
 * Automatic size control (`pty.autoSize`): a window nobody sizes stays at tmux's default 80×24, so while no primary
 * shows a window, one viewer showing it (the newest) becomes primary automatically; a primary that attaches (or
 * selects the window) takes it back, and when the last primary leaves a viewer gets it again. Changes are announced
 * with `role` frames (a client that attaches finds its role in `ready`). An explicit hand-over (giveSizeControl) is
 * never undone automatically.
 *
 * Slow clients (a phone on a mobile network): once HOLD_BYTES wait in a socket, its terminal is held until most of
 * them are out. Seconds of old output in the queue would make the screen lag and Ctrl-C seem dead.
 */
import {
  PTY_PARAMS,
  type PtyClientMessage,
  type PtyServerMessage,
  type SizeControlResponse,
  type TerminalClient,
} from "@ccx/protocol";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { CcxError, toCcxError } from "../errors";
import type { PtyBridge, PtyRole, PtySession, PtySize } from "../interfaces";

/** Per-connection data the server attaches at upgrade time (`kind` lets it share one websocket handler). */
export interface PtyWsData {
  kind: "pty";
  threadId: string;
  size: PtySize;
  /** Size role asked for at attach (`?role=`, else the listener's default). */
  role: PtyRole;
  /** `?lineScroll=true`: one line per wheel report. */
  lineScroll?: boolean;
  /** `?open=false`: attach only, never start what ended in the window. */
  noOpen?: boolean;
  /** Connected over the Tailscale listener. */
  remote?: boolean;
  /** Set when the client authenticated with a paired device's token (revocation closes it). */
  deviceId?: string;
  /** @internal size control was given automatically (no primary showed the window); taken back by a primary */
  autoPrimary?: boolean;
  /** @internal size control was taken by hand (giveSizeControl): a primary that attaches later does not take it */
  explicit?: boolean;
  /** @internal */
  session?: PtySession;
  /** @internal input that arrived before the attach finished */
  pending?: (string | Uint8Array)[];
  /** @internal the socket is behind: its terminal is held */
  held?: boolean;
  /** @internal */
  closed?: boolean;
}

export const PTY_WS_CLOSE = { normal: 1000, serverError: 1011, policy: 1008 } as const;

/** Input queued while the attach is starting (keystrokes only; larger means a misbehaving client). */
const MAX_PENDING_BYTES = 64 * 1024;
/** Output waiting in a socket that holds its terminal, and what may still wait when it goes on (so the line stays busy). */
export const HOLD_BYTES = 64 * 1024;
const RELEASE_BYTES = 16 * 1024;
/** Text frames are small JSON control messages. */
const MAX_TEXT_FRAME = 4096;

export function isPtyWsData(data: unknown): data is PtyWsData {
  return typeof data === "object" && data !== null && (data as { kind?: unknown }).kind === "pty";
}

/** `?cols=&rows=` (PTY_PARAMS): integers 1…1000, default 80×24. Anything else → CcxError("bad_request"). */
export function parsePtySize(url: URL): PtySize {
  const read = (name: string, fallback: number): number => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return fallback;
    if (!/^\d{1,4}$/.test(raw)) throw new CcxError("bad_request", `${name} must be an integer 1-1000`);
    const n = Number(raw);
    if (n < 1 || n > 1000) throw new CcxError("bad_request", `${name} must be an integer 1-1000`);
    return n;
  };
  return { cols: read(PTY_PARAMS.cols, 80), rows: read(PTY_PARAMS.rows, 24) };
}

/** `?role=primary|viewer` (PTY_PARAMS.role); absent → `fallback`. */
export function parsePtyRole(url: URL, fallback: PtyRole): PtyRole {
  const raw = url.searchParams.get(PTY_PARAMS.role);
  if (raw === null || raw === "") return fallback;
  if (raw !== "primary" && raw !== "viewer") throw new CcxError("bad_request", "role must be primary or viewer");
  return raw;
}

/**
 * Upgrade data for the server: `server.upgrade(req, { data: ptyUpgradeData(threadId, url, defaultRole) })`.
 * `defaultRole`: what a client that does not say gets (desktop on loopback: primary; phone: viewer).
 */
export function ptyUpgradeData(threadId: string, url: URL, defaultRole: PtyRole = "primary"): PtyWsData {
  const data: PtyWsData = { kind: "pty", threadId, size: parsePtySize(url), role: parsePtyRole(url, defaultRole) };
  if (url.searchParams.get(PTY_PARAMS.lineScroll) === "true") data.lineScroll = true;
  if (url.searchParams.get(PTY_PARAMS.open) === "false") data.noOpen = true;
  return data;
}

/** Validates a text frame; undefined when it is not a well-formed PtyClientMessage. */
export function parsePtyClientMessage(text: string): PtyClientMessage | undefined {
  if (text.length > MAX_TEXT_FRAME) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const msg = value as Record<string, unknown>;
  const allowed = new Set(["type", "cols", "rows", "threadId"]);
  if (Object.keys(msg).some((k) => !allowed.has(k))) return undefined;
  const dim = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 1000;
  if (msg.type === "resize") {
    if (!dim(msg.cols) || !dim(msg.rows)) return undefined;
    return { type: "resize", cols: msg.cols as number, rows: msg.rows as number };
  }
  if (msg.type === "select") {
    if (typeof msg.threadId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(msg.threadId)) return undefined;
    return { type: "select", threadId: msg.threadId };
  }
  return undefined;
}

export interface PtyWsOptions {
  /** Bytes buffered per socket before Bun closes it (slow client). Default 8 MiB. */
  backpressureLimit?: number;
  log?(message: string, err?: unknown): void;
}

/**
 * Bun websocket handler for PTY sockets. The server either uses `handler` directly on a PTY-only server, or
 * dispatches to `open/message/drain/close` when `isPtyWsData(ws.data)` (one Bun.serve has one websocket handler).
 */
export class PtyWsHandler {
  private readonly sockets = new Set<ServerWebSocket<PtyWsData>>();
  /** Size-control rebalancing per window target, serialised (setRole runs tmux). */
  private readonly balancing = new Map<string, Promise<void>>();
  readonly handler: WebSocketHandler<PtyWsData>;

  constructor(
    private readonly bridge: PtyBridge,
    private readonly opts: PtyWsOptions = {},
  ) {
    this.handler = {
      backpressureLimit: opts.backpressureLimit ?? 8 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      idleTimeout: 120,
      sendPings: true,
      open: (ws) => this.open(ws),
      message: (ws, msg) => this.message(ws, msg),
      drain: (ws) => this.drain(ws),
      close: (ws) => this.close(ws),
    };
  }

  get connections(): number {
    return this.sockets.size;
  }

  open(ws: ServerWebSocket<PtyWsData>): void {
    this.sockets.add(ws);
    const data = ws.data;
    void this.bridge
      .open(
        data.threadId,
        data.size,
        (chunk) => {
          if (data.closed) return;
          ws.sendBinary(chunk, data.remote === true);
          if (!data.held && ws.getBufferedAmount() > HOLD_BYTES) this.hold(ws, true);
        },
        { role: data.role, lineScroll: data.lineScroll, noOpen: data.noOpen },
      )
      .then(
        async (session) => {
          if (data.closed) {
            void session.close();
            return;
          }
          data.session = session;
          if (data.held) session.hold(true);
          // Before anything is awaited: what is typed from here on goes straight to the program.
          for (const input of data.pending ?? []) session.write(input);
          data.pending = undefined;
          // Size control before `ready`: the client learns its (possibly automatic) role there.
          await this.balance(session.threadId, ws);
          if (data.closed) return;
          send(ws, {
            type: "ready",
            threadId: session.threadId,
            viewSession: session.viewSession,
            clientId: session.id,
            role: session.role,
            ...(session.lineScroll ? { lineScroll: true } : {}),
          });
          void session.exited.then((code) => {
            if (data.closed) return;
            send(ws, code === null ? { type: "exit" } : { type: "exit", code });
            ws.close(PTY_WS_CLOSE.normal, "terminal closed");
          });
        },
        (err: unknown) => {
          const e = toCcxError(err);
          if (e.code === "internal") this.opts.log?.(`pty: open ${data.threadId} failed`, err);
          if (data.closed) return;
          send(ws, { type: "error", message: e.message });
          ws.close(e.code === "internal" ? PTY_WS_CLOSE.serverError : PTY_WS_CLOSE.policy, e.code);
        },
      );
  }

  message(ws: ServerWebSocket<PtyWsData>, msg: string | Buffer): void {
    const data = ws.data;
    if (typeof msg !== "string") {
      const bytes = new Uint8Array(msg);
      if (data.session) data.session.write(bytes);
      else this.queue(ws, bytes);
      return;
    }
    const parsed = parsePtyClientMessage(msg);
    if (!parsed) {
      send(ws, { type: "error", message: "invalid control message" });
      return;
    }
    const session = data.session;
    if (!session) {
      send(ws, { type: "error", message: "terminal is not ready" });
      return;
    }
    if (parsed.type === "resize") {
      session.resize({ cols: parsed.cols as number, rows: parsed.rows as number });
      return;
    }
    const target = parsed.threadId as string;
    const previous = session.threadId;
    session.select(target).then(
      async () => {
        // It left one window and shows another: size control may move on both.
        await this.balance(target, ws);
        if (previous !== target) void this.balance(previous);
        send(ws, {
          type: "selected",
          threadId: target,
          viewSession: session.viewSession,
          clientId: session.id,
          role: session.role,
        });
      },
      (err: unknown) => send(ws, { type: "error", message: toCcxError(err).message }),
    );
  }

  /** Bun: some of what waited in the socket went out. */
  drain(ws: ServerWebSocket<PtyWsData>): void {
    if (ws.data.held && ws.getBufferedAmount() <= RELEASE_BYTES) this.hold(ws, false);
  }

  private hold(ws: ServerWebSocket<PtyWsData>, on: boolean): void {
    ws.data.held = on;
    ws.data.session?.hold(on);
  }

  close(ws: ServerWebSocket<PtyWsData>): void {
    this.sockets.delete(ws);
    ws.data.closed = true;
    ws.data.pending = undefined;
    const session = ws.data.session;
    ws.data.session = undefined;
    if (session) {
      session.close().catch((err) => this.opts.log?.("pty: close failed", err));
      // The last primary may have left: a viewer gets size control.
      if (session.role === "primary") void this.balance(session.threadId);
    }
  }

  /**
   * Automatic size control for the window `threadId` (see the module notes). `quiet`: a socket about to get `ready`
   * (its role is in that frame). Serialised per window; never throws.
   */
  balance(threadId: string, quiet?: ServerWebSocket<PtyWsData>): Promise<void> {
    const prev = this.balancing.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(() => this.rebalance(threadId, quiet))
      .catch((err) => this.opts.log?.(`pty: size control for ${threadId} failed`, err));
    this.balancing.set(threadId, next);
    void next.finally(() => {
      if (this.balancing.get(threadId) === next) this.balancing.delete(threadId);
    });
    return next;
  }

  private async rebalance(threadId: string, quiet?: ServerWebSocket<PtyWsData>): Promise<void> {
    const showing = [...this.sockets].filter((ws) => !ws.data.closed && ws.data.session?.threadId === threadId);
    const roleOf = (ws: ServerWebSocket<PtyWsData>) => ws.data.session?.role;
    const setRole = async (ws: ServerWebSocket<PtyWsData>, role: PtyRole, auto: boolean) => {
      const s = ws.data.session;
      if (!s) return; // it closed meanwhile
      await s.setRole(role);
      ws.data.autoPrimary = auto;
      if (ws !== quiet) send(ws, { type: "role", role, clientId: s.id, threadId });
    };
    const primaries = showing.filter((ws) => roleOf(ws) === "primary");
    const chosen = primaries.filter((ws) => !ws.data.autoPrimary);
    if (chosen.length > 0) {
      // A real primary is here: automatic ones step back.
      for (const ws of primaries) if (ws.data.autoPrimary) await setRole(ws, "viewer", false);
      // Someone took the size by hand: one that attached since shows it, and can take over.
      const holder = chosen.find((ws) => ws.data.explicit);
      if (holder) for (const ws of chosen) if (ws !== holder) await setRole(ws, "viewer", false);
      return;
    }
    if (primaries.length > 0) return; // an automatic primary already sizes it
    const viewer = showing.at(-1); // the newest
    if (viewer) await setRole(viewer, "primary", true);
  }

  /**
   * Token rotation (ADR 0002 C13): close every PTY socket opened with the token; the daemon keeps serving. A paired
   * device has a key of its own, which still counts.
   */
  disconnectAll(code: number, reason: string): void {
    for (const ws of [...this.sockets]) {
      if (ws.data.deviceId !== undefined) continue;
      this.close(ws);
      ws.close(code, reason);
    }
  }

  /** Terminals showing `threadId` now, and the one whose size the window follows (the first primary). */
  sizeControl(threadId: string): SizeControlResponse {
    const clients: TerminalClient[] = [];
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (!session || session.threadId !== threadId) continue;
      clients.push({
        clientId: session.id,
        role: session.role,
        cols: session.size.cols,
        rows: session.size.rows,
        remote: ws.data.remote === true,
        ...(ws.data.deviceId ? { deviceId: ws.data.deviceId } : {}),
      });
    }
    const controller = clients.find((c) => c.role === "primary");
    return { threadId, ...(controller ? { controller } : {}), clients };
  }

  /**
   * POST /v1/threads/:id/size-control: `clientId` (showing `threadId`) becomes primary; every other primary showing
   * the thread becomes a viewer. Changed connections get a `role` frame. 404 when no such terminal shows the thread.
   */
  async giveSizeControl(threadId: string, clientId: string): Promise<SizeControlResponse> {
    const showing = [...this.sockets].filter((ws) => ws.data.session?.threadId === threadId);
    const target = showing.find((ws) => ws.data.session?.id === clientId);
    if (!target?.data.session) {
      throw new CcxError("not_found", `no terminal ${clientId} is showing thread ${threadId}`);
    }
    // Take it away from the others first, so two clients never fight over the size.
    for (const ws of showing) {
      const s = ws.data.session; // undefined: it closed meanwhile
      if (!s || ws === target || s.role !== "primary") continue;
      await s.setRole("viewer");
      ws.data.autoPrimary = false;
      ws.data.explicit = false;
      send(ws, { type: "role", role: "viewer", clientId: s.id, threadId });
    }
    const t = target.data.session;
    if (!t) throw new CcxError("not_found", `terminal ${clientId} just closed`);
    // Chosen explicitly: no longer an automatic primary that a later primary would take over from.
    target.data.autoPrimary = false;
    target.data.explicit = true;
    if (t.role !== "primary") {
      await t.setRole("primary");
      send(target, { type: "role", role: "primary", clientId: t.id, threadId });
    }
    return this.sizeControl(threadId);
  }

  /** A paired device was revoked: close its terminals with `code`. */
  disconnectDevice(deviceId: string, code: number, reason: string): void {
    for (const ws of [...this.sockets]) {
      if (ws.data.deviceId !== deviceId) continue;
      this.close(ws);
      ws.close(code, reason);
    }
  }

  /** Daemon shutdown: close every PTY socket (view sessions go with them). */
  async closeAll(): Promise<void> {
    for (const ws of [...this.sockets]) {
      this.close(ws);
      ws.close(1001, "daemon shutting down");
    }
    await this.bridge.closeAll();
  }

  private queue(ws: ServerWebSocket<PtyWsData>, input: Uint8Array): void {
    if (!ws.data.pending) ws.data.pending = [];
    const pending = ws.data.pending;
    const size = pending.reduce((n, p) => n + (typeof p === "string" ? p.length : p.byteLength), 0);
    if (size + input.byteLength > MAX_PENDING_BYTES) return;
    pending.push(input);
  }
}

function send(ws: ServerWebSocket<PtyWsData>, msg: PtyServerMessage): void {
  ws.send(JSON.stringify(msg));
}
