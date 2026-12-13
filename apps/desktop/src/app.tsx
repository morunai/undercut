import { FolderPlus, Loader2, TerminalSquare, Unplug, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { AddProjectDialog } from "@/components/add-project";
import { BackgroundPanel } from "@/components/background-panel";
import { CommandPalette } from "@/components/command-palette";
import { ConnectionBanner } from "@/components/connection-banner";
import { Sidebar } from "@/components/sidebar";
import { TabBar } from "@/components/tab-bar";
import { Pane } from "@/components/thread-pane";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn, isMac } from "@/lib/utils";
import { useApp } from "@/state/context";
import { TIMING } from "@/styles/status";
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

  const panes = ui.split ? ui.panes : [ui.panes[0], null];

  return (
    <TooltipProvider delayDuration={TIMING.tooltipDelay}>
      <div className="flex h-full bg-surface-base text-text-primary">
        <Sidebar inTauri={inTauri} />
        <main className="flex min-w-0 flex-1 flex-col">
          <TabBar inTauri={inTauri} />
          <ConnectionBanner connection={connection} onRetry={() => store.reconnect()} />
          <div className="flex min-h-0 flex-1">
            {!loaded && connection.status === "down" ? (
              // Never reached the daemon this session: nothing to show yet, say why instead of spinning.
              <Centered>
                <Unplug className="size-6 text-status-failed-dot" />
                <div className="space-y-1">
                  <h2 className="ccx-text-heading">Can't reach the daemon</h2>
                  <p className="max-w-sm text-base text-text-secondary">
                    It runs as a launchd agent and normally restarts on its own; threads appear as soon as it answers.
                    Claude sessions already running in tmux are unaffected.
                  </p>
                </div>
                <Button variant="secondary" size="md" onClick={() => store.reconnect()}>
                  Retry now
                </Button>
              </Centered>
            ) : !loaded ? (
              <Centered>
                <Loader2 className="size-4 animate-spin text-text-tertiary" />
                <span className="text-md text-text-secondary">Loading threads…</span>
              </Centered>
            ) : state.daemon.projects.length === 0 ? (
              <NoProjects onAdd={() => void store.requestAddProject()} />
            ) : !panes[0] ? (
              <NoTabs onNew={() => void store.createThread()} />
            ) : (
              panes.map((id, i) =>
                id ? (
                  <div key={i} className={cn("flex min-w-0 flex-1", i === 1 && "border-l border-border-subtle")}>
                    <Pane tabId={id} pane={i as 0 | 1} />
                  </div>
                ) : null,
              )
            )}
          </div>
        </main>
        {ui.backgroundOpen && <BackgroundPanel />}
      </div>
      <CommandPalette />
      <AddProjectDialog />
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

/** A failed command (patterns §12: "An action failed"). Dismisses itself after `timing.toast-with-action`. */
function CommandErrorToast({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  // Ref, so frequent store re-renders (new onDismiss identity) do not restart the timer.
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const t = setTimeout(() => dismiss.current(), TIMING.toastWithAction);
    return () => clearTimeout(t);
  }, []);
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-1/2 z-(--ccx-z-index-toast) flex w-(--ccx-layout-toast-width) -translate-x-1/2 items-center gap-2 overflow-hidden rounded-lg border border-border-default bg-surface-raised py-2 pr-1.5 pl-3.5 text-md shadow-toast"
    >
      <span className="absolute inset-y-0 left-0 w-0.5 bg-status-failed-dot" />
      <span className="min-w-0 flex-1 truncate text-text-primary">{message}</span>
      <Button size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">{children}</div>;
}

function NoProjects({ onAdd }: { onAdd: () => void }) {
  return (
    <Centered>
      <div className="flex size-10 items-center justify-center rounded-lg border border-border-default bg-surface-panel">
        <FolderPlus className="size-5 text-text-secondary" />
      </div>
      <div className="space-y-1">
        <h2 className="ccx-text-heading">No projects yet</h2>
        <p className="max-w-sm text-base text-text-secondary">
          Add a git repository, or a folder of repositories (a workspace). Threads you start there, or in any plain
          terminal, show up here.
        </p>
      </div>
      <Button variant="primary" size="md" onClick={onAdd}>
        <FolderPlus /> Add project…
      </Button>
      <p className="text-sm text-text-tertiary">
        or <code className="font-mono select-text">ccx project add ~/code/my-repo</code>
      </p>
    </Centered>
  );
}

function NoTabs({ onNew }: { onNew: () => void }) {
  return (
    <Centered>
      <TerminalSquare className="size-6 text-text-tertiary" />
      <p className="text-md text-text-secondary">
        No thread open. Pick one in the sidebar or press <kbd className="font-mono">{isMac ? "⌘" : "Ctrl+"}K</kbd>.
      </p>
      <Button variant="primary" size="md" onClick={onNew}>
        New thread
      </Button>
    </Centered>
  );
}
