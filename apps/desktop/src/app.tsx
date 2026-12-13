import { FolderPlus, Loader2, TerminalSquare, Unplug, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { BackgroundPanel } from "@/components/background-panel";
import { CommandPalette } from "@/components/command-palette";
import { ConnectionBanner } from "@/components/connection-banner";
import { Sidebar } from "@/components/sidebar";
import { TabBar } from "@/components/tab-bar";
import { ThreadPane } from "@/components/thread-pane";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn, isMac } from "@/lib/utils";
import { useApp } from "@/state/context";
import { matchShortcut } from "@/terminal/shortcuts";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function App() {
  const [state, store] = useApp();
  const { ui, connection, loaded } = state;

  useEffect(() => {
    // Capture phase so shortcuts win over the focused terminal.
    const onKey = (e: KeyboardEvent) => {
      const s = matchShortcut(e);
      if (!s) return;
      e.preventDefault();
      e.stopPropagation();
      if (s === "palette") store.setPaletteOpen(!store.getState().ui.paletteOpen);
      else if (s === "split") store.toggleSplit();
      else if (s === "background") store.toggleBackground();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [store]);

  const offline = connection.status !== "open";
  const panes = ui.split ? ui.panes : [ui.panes[0], null];

  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex h-full bg-background text-foreground">
        <Sidebar inTauri={inTauri} />
        <main className="flex min-w-0 flex-1 flex-col">
          <TabBar inTauri={inTauri} />
          <ConnectionBanner connection={connection} onRetry={() => store.reconnect()} />
          <div className={cn("flex min-h-0 flex-1 transition-opacity", offline && loaded && "opacity-60")}>
            {!loaded && connection.status === "down" ? (
              // Never reached the daemon this session: nothing to show yet, say why instead of spinning.
              <Centered>
                <Unplug className="size-6 text-status-failed" />
                <div className="space-y-1">
                  <h2 className="text-base font-medium">Can't reach the daemon</h2>
                  <p className="max-w-sm text-sm text-muted-foreground">
                    It runs as a launchd agent and normally restarts on its own; threads appear as soon as it
                    answers. Claude sessions already running in tmux are unaffected.
                  </p>
                </div>
                <Button variant="secondary" size="md" onClick={() => store.reconnect()}>
                  Retry now
                </Button>
              </Centered>
            ) : !loaded ? (
              <Centered>
                <Loader2 className="size-4 animate-spin text-subtle-foreground" />
                <span className="text-sm text-muted-foreground">Loading threads…</span>
              </Centered>
            ) : state.daemon.projects.length === 0 ? (
              <NoProjects />
            ) : !panes[0] ? (
              <NoTabs onNew={() => void store.createThread()} />
            ) : (
              panes.map((id, i) =>
                id ? (
                  <div key={i} className={cn("flex min-w-0 flex-1", i === 1 && "border-l border-border")}>
                    <ThreadPane threadId={id} pane={i as 0 | 1} />
                  </div>
                ) : null,
              )
            )}
          </div>
        </main>
        {ui.backgroundOpen && <BackgroundPanel />}
      </div>
      <CommandPalette />
      {state.commandError && (
        <CommandErrorToast
          key={state.commandError.at}
          message={state.commandError.message}
          onDismiss={() => store.dismissCommandError()}
        />
      )}
    </TooltipProvider>
  );
}

/** A failed command (new thread, fork, permission decision). Dismisses itself after a while. */
function CommandErrorToast({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  // Ref, so frequent store re-renders (new onDismiss identity) do not restart the timer.
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const t = setTimeout(() => dismiss.current(), 8_000);
    return () => clearTimeout(t);
  }, []);
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-1/2 z-50 flex max-w-lg -translate-x-1/2 items-center gap-2 rounded-md border border-status-failed/30 bg-surface-overlay py-1.5 pr-1.5 pl-3 text-xs shadow-lg"
    >
      <span className="min-w-0 truncate text-foreground">{message}</span>
      <Button size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">{children}</div>;
}

function NoProjects() {
  return (
    <Centered>
      <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-surface">
        <FolderPlus className="size-5 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <h2 className="text-base font-medium">No projects yet</h2>
        <p className="max-w-sm text-sm text-muted-foreground">
          Add a repository with the daemon CLI. Threads you start there — or in any plain terminal — show up here.
        </p>
      </div>
      <code className="rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-muted-foreground select-text">
        ccx project add ~/code/my-repo
      </code>
    </Centered>
  );
}

function NoTabs({ onNew }: { onNew: () => void }) {
  return (
    <Centered>
      <TerminalSquare className="size-6 text-subtle-foreground" />
      <p className="text-sm text-muted-foreground">
        No thread open. Pick one in the sidebar or press <kbd className="font-mono">{isMac ? "⌘" : "Ctrl+"}K</kbd>.
      </p>
      <Button variant="secondary" size="md" onClick={onNew}>
        New thread
      </Button>
    </Centered>
  );
}
