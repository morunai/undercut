import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { Loader2, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { terminalFont, terminalTheme } from "@/styles/terminal-theme";
import { useTransport } from "./context";
import { isAppShortcut } from "./shortcuts";
import type { TerminalSession, TerminalStatus } from "./transport";

/** "Attaching…" shows only if attaching takes longer than this (patterns §3). */
const ATTACH_HINT_DELAY_MS = 300;

/**
 * xterm.js attached to the thread's tmux window through the `TerminalTransport` (SPEC §5, ADR 0001 D32).
 * One xterm and one PTY session per pane: switching threads sends `select` (tmux select-window) instead of
 * remounting (patterns §3). Unmounting only detaches — the tmux window and `claude` keep running (SPEC §4.6).
 *
 * A session that ended (bridge closed, daemon restarted, tmux server gone) is re-attached on the next tab switch,
 * when the daemon connection comes back, or with "Reattach". `threadId` may also be a lane id (lane shell, ADR 0003).
 */
export function TerminalView({
  threadId,
  focused,
  stale,
  footer,
}: {
  threadId: string;
  focused: boolean;
  /** Daemon down: the last frame dims (patterns §14). */
  stale?: boolean;
  /** Bar under the terminal (e.g. "Claude exited"). */
  footer?: React.ReactNode;
}) {
  const transport = useTransport();
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const session = useRef<TerminalSession | null>(null);
  const attachedTo = useRef(threadId);
  const [status, setStatus] = useState<TerminalStatus>({ state: "attaching" });
  const [showAttaching, setShowAttaching] = useState(false);
  /** Bumped to throw away an ended session and attach a fresh one. */
  const [epoch, setEpoch] = useState(0);
  const ended = status.state === "detached" || status.state === "exited";
  const endedRef = useRef(ended);
  endedRef.current = ended;

  // Attach once per pane; the initial thread is read from the ref, later switches go through `select`.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const t = new Terminal({
      theme: terminalTheme,
      fontFamily: terminalFont.fontFamily,
      fontSize: terminalFont.fontSize,
      lineHeight: terminalFont.lineHeight,
      cursorBlink: true,
      // Unicode11 (emoji / CJK widths, as Claude Code assumes) is a proposed API in xterm 6.
      allowProposedApi: true,
      scrollback: 5000,
      macOptionIsMeta: true,
      // Draw box/block glyphs ourselves so they tile seamlessly (logo, borders, meters).
      customGlyphs: true,
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    const unicode = new Unicode11Addon();
    t.loadAddon(unicode);
    t.unicode.activeVersion = "11";
    t.open(el);
    // GPU renderer: crisp glyphs and fast redraws; falls back to the DOM renderer if WebGL is lost.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      t.loadAddon(webgl);
    } catch {
      // No WebGL (rare in WKWebView): the default renderer still works.
    }
    // Let app shortcuts (Cmd+K, split, …) reach the window instead of the PTY.
    t.attachCustomKeyEventHandler((e) => !isAppShortcut(e));
    safeFit(fit);

    const s = transport.attach(attachedTo.current, { cols: t.cols, rows: t.rows });
    session.current = s;
    const offData = s.onData((bytes) => t.write(bytes));
    const offStatus = s.onStatus(setStatus);
    const input = t.onData((d) => s.write(d));
    const resize = t.onResize((size) => s.resize(size));
    const ro = new ResizeObserver(() => safeFit(fit));
    ro.observe(el);
    term.current = t;

    return () => {
      ro.disconnect();
      resize.dispose();
      input.dispose();
      offStatus();
      offData();
      s.dispose();
      t.dispose();
      term.current = null;
      session.current = null;
    };
    // `epoch` re-runs the attach on purpose (reattach after the session ended).
  }, [transport, epoch]);

  const reattach = () => {
    attachedTo.current = threadId;
    setStatus({ state: "attaching" });
    setEpoch((e) => e + 1);
  };

  useEffect(() => {
    if (attachedTo.current === threadId) return;
    if (endedRef.current) {
      // The old session is gone: `select` would go nowhere. Attach straight to the new tab.
      attachedTo.current = threadId;
      setStatus({ state: "attaching" });
      setEpoch((e) => e + 1);
      return;
    }
    attachedTo.current = threadId;
    session.current?.select(threadId);
  }, [threadId]);

  // Daemon back (e.g. restarted after a crash): re-attach a session that ended while it was away.
  const wasStale = useRef(stale);
  useEffect(() => {
    const cameBack = wasStale.current && !stale;
    wasStale.current = stale;
    if (cameBack && endedRef.current) {
      attachedTo.current = threadId;
      setStatus({ state: "attaching" });
      setEpoch((e) => e + 1);
    }
  }, [stale, threadId]);

  useEffect(() => {
    if (status.state !== "attaching") {
      setShowAttaching(false);
      return;
    }
    const timer = setTimeout(() => setShowAttaching(true), ATTACH_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (focused) term.current?.focus();
  }, [focused, threadId]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface-terminal">
      <div className={cn("min-h-0 flex-1 py-1.5 pl-2", stale && "opacity-(--ccx-opacity-stale)")}>
        <div ref={host} className="h-full w-full" data-testid="terminal" data-thread-id={threadId} />
      </div>
      {showAttaching && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-sm text-text-secondary">
          <Loader2 className="size-4 animate-spin" />
          Attaching to <code className="font-mono">ccx:{threadId}</code>…
        </div>
      )}
      {ended && (
        <TerminalBar>
          <span className="shrink-0 text-text-primary">Terminal detached. Your session keeps running in tmux.</span>
          <code className="ml-auto min-w-0 truncate font-mono text-text-tertiary select-text">
            tmux -L ccx attach -t ccx:{threadId}
          </code>
          <Button size="sm" variant="outline" onClick={reattach} disabled={stale}>
            <RotateCw /> Reattach
          </Button>
        </TerminalBar>
      )}
      {footer}
    </div>
  );
}

/** Bottom bar inside the terminal well (patterns §3 states). */
export function TerminalBar({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-3 border-t border-border-subtle bg-surface-panel px-3 text-sm">
      {children}
    </div>
  );
}

function safeFit(fit: FitAddon) {
  try {
    fit.fit();
  } catch {
    // Element not laid out yet (e.g. hidden); the ResizeObserver will retry.
  }
}
