import { GitFork, ShieldQuestion } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { forkBreadcrumb } from "@/lib/tree";
import { cn } from "@/lib/utils";
import type { PermissionRequest } from "@/protocol/types";
import { useApp } from "@/state/context";
import type { PaneIndex } from "@/state/store";
import { TerminalView } from "@/terminal/terminal-view";
import { AgentStrip } from "./agent-strip";
import { StatusHeader } from "./status-header";
import { TranscriptPanel } from "./transcript-panel";

/**
 * One terminal pane: statusline header, agent strip, and the real terminal as the main view.
 * A selected subagent's transcript opens BESIDE the terminal; the terminal always stays visible.
 */
export function ThreadPane({ threadId, pane }: { threadId: string; pane: PaneIndex }) {
  const [state, store] = useApp();
  const { threads, agents, statuslines, permissions } = state.daemon;
  const thread = threads.find((t) => t.id === threadId);
  const threadAgents = useMemo(() => agents.filter((a) => a.threadId === threadId), [agents, threadId]);
  const focused = state.ui.focusedPane === pane;

  if (!thread) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-subtle-foreground">Thread no longer exists.</div>
    );
  }

  const selectedId = state.ui.selectedAgent[threadId] ?? null;
  const selected = threadAgents.find((a) => a.id === selectedId && a.kind === "subagent");
  const crumb = forkBreadcrumb(thread, threads);
  const permission = permissions.find((p) => p.threadId === threadId);

  return (
    <section
      aria-label={`Thread ${thread.title}`}
      data-pane={pane}
      data-focused={focused}
      onMouseDownCapture={() => store.focusPane(pane)}
      className={cn(
        "flex min-w-0 flex-1 flex-col",
        state.ui.split && "border-t",
        state.ui.split && (focused ? "border-t-primary/70" : "border-t-transparent"),
      )}
    >
      {crumb && (
        <div className="flex h-6 shrink-0 items-center gap-1.5 border-b border-border px-3 text-2xs text-subtle-foreground">
          <GitFork className="size-3" />
          <span className="truncate">{crumb}</span>
        </div>
      )}
      <StatusHeader thread={thread} statusline={statuslines.find((s) => s.threadId === threadId)} />
      <AgentStrip agents={threadAgents} selectedId={selected ? selected.id : null} onSelect={(id) => store.selectAgent(threadId, id)} />
      {permission && <PermissionBar permission={permission} onDecide={(d) => void store.resolvePermission(permission.id, d)} />}
      <div className="flex min-h-0 flex-1">
        <TerminalView threadId={threadId} focused={focused} />
        {selected && (
          <TranscriptPanel
            key={selected.id}
            agent={selected}
            messages={state.transcripts[selected.id]}
            error={state.transcriptErrors[selected.id]}
            onRetry={() => void store.loadTranscript(selected.id)}
            onClose={() => store.selectAgent(threadId, null)}
          />
        )}
      </div>
    </section>
  );
}

/** Pending permission for this thread. The TUI shows the same prompt; whichever answers first wins. */
function PermissionBar({ permission, onDecide }: { permission: PermissionRequest; onDecide: (d: "allow" | "deny") => void }) {
  return (
    <div role="alert" className="flex h-8 shrink-0 items-center gap-2 border-b border-status-needs-input/25 bg-warning-soft px-3 text-xs">
      <ShieldQuestion className="size-3.5 text-status-needs-input" />
      <span className="font-medium">{permission.toolName}</span>
      <code className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{permission.summary}</code>
      <span className="ml-auto flex shrink-0 gap-1">
        <Button size="sm" variant="secondary" onClick={() => onDecide("deny")}>
          Deny
        </Button>
        <Button size="sm" variant="default" onClick={() => onDecide("allow")}>
          Allow
        </Button>
      </span>
    </div>
  );
}
