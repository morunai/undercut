import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import { readTerminalTheme } from "@/theme/xterm";
import { useTransport } from "./context";
import { isAppShortcut } from "./shortcuts";

/**
 * xterm.js attached to one thread's tmux window through the `TerminalTransport` (SPEC §5).
 * Re-attaches when `threadId` changes; unmounting only detaches — the tmux window and its
 * `claude` process keep running (SPEC §4.6).
 */
export function TerminalView({ threadId, focused }: { threadId: string; focused: boolean }) {
  const transport = useTransport();
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const { theme, fontFamily, fontSize, lineHeight } = readTerminalTheme();
    const t = new Terminal({
      theme,
      fontFamily,
      fontSize,
      lineHeight,
      cursorBlink: true,
      allowProposedApi: false,
      scrollback: 5000,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(el);
    // Let app shortcuts (Cmd+K, split, …) reach the window instead of the PTY.
    t.attachCustomKeyEventHandler((e) => !isAppShortcut(e));
    safeFit(fit);

    const session = transport.attach(threadId, { cols: t.cols, rows: t.rows });
    const offData = session.onData((bytes) => t.write(bytes));
    const input = t.onData((d) => session.write(d));
    const resize = t.onResize((size) => session.resize(size));
    const ro = new ResizeObserver(() => safeFit(fit));
    ro.observe(el);
    term.current = t;

    return () => {
      ro.disconnect();
      resize.dispose();
      input.dispose();
      offData();
      session.dispose();
      t.dispose();
      term.current = null;
    };
  }, [threadId, transport]);

  useEffect(() => {
    if (focused) term.current?.focus();
  }, [focused, threadId]);

  return (
    <div className="min-h-0 min-w-0 flex-1 bg-(--term-background) py-1.5 pl-2.5">
      <div ref={host} className="h-full w-full" data-testid="terminal" data-thread-id={threadId} />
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
