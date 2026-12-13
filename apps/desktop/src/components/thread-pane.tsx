import type { PermissionRequest, Thread } from "@ccx/protocol";
import { Copy, Eye, FolderLock, LogIn, ShieldQuestion } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { isLaneId, laneLabel, threadCwd } from "@/lib/lanes";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/context";
import type { PaneIndex } from "@/state/store";
import { TerminalBar, TerminalView } from "@/terminal/terminal-view";
import { AgentStrip } from "./agent-strip";
import { LaneHeader } from "./lane-header";
import { StatusHeader } from "./status-header";
import { TranscriptPanel } from "./transcript-panel";

/**
 * One terminal pane (patterns §3): a thread (statusline header, agent strip, terminal) or, when the tab id is a lane
 * id, a lane shell (ADR 0003). A selected subagent's transcript opens BESIDE the terminal; the terminal always stays
 * visible. The terminal sits at the same place in the tree for both kinds, so switching tabs is a tmux
 * `select-window` on the same PTY, never a remount.
 */
export function Pane({ tabId, pane }: { tabId: string; pane: PaneIndex }) {
  const [state, store] = useApp();
  const { threads, agents, statuslines, permissions } = state.daemon;
  const laneTab = isLaneId(tabId);
  const lane = laneTab ? state.daemon.lanes?.find((l) => l.id === tabId) : undefined;
  const thread = laneTab ? undefined : threads.find((t) => t.id === tabId);
  const threadAgents = useMemo(() => agents.filter((a) => a.threadId === tabId), [agents, tabId]);
  const focused = state.ui.focusedPane === pane;
  const live = state.connection.status === "open";

  if (!thread && !lane) {
    return (
      <div className="flex flex-1 items-center justify-center text-md text-text-tertiary">
        {laneTab ? "Lane no longer exists (its worktree was removed)." : "Thread no longer exists."}
      </div>
    );
  }

  const selectedId = state.ui.selectedAgent[tabId] ?? null;
  const selected = thread ? threadAgents.find((a) => a.id === selectedId && a.kind === "subagent") : undefined;
  const permission = thread ? permissions.find((p) => p.threadId === tabId && p.status === "pending") : undefined;
  const runningSubagents = threadAgents.filter(
    (a) => a.kind === "subagent" && (a.status === "running" || a.status === "starting"),
  ).length;
  const title = lane ? `Lane shell ${laneLabel(lane)}` : `Thread ${thread?.title}`;

  return (
    <section
      aria-label={title}
      data-pane={pane}
      data-focused={focused}
      onMouseDownCapture={() => store.focusPane(pane)}
      className={cn(
        "flex min-w-0 flex-1 flex-col",
        state.ui.split && !focused && "opacity-(--ccx-opacity-pane-unfocused)",
        state.ui.split && focused && "shadow-[inset_0_0_0_1px_var(--ccx-color-accent-default)]",
      )}
    >
      {lane && <LaneHeader lane={lane} />}
      {thread && (
        <StatusHeader
          thread={thread}
          threads={threads}
          statusline={statuslines.find((s) => s.threadId === tabId)}
          permission={permission}
          runningSubagents={runningSubagents}
          live={live}
          onOpenParent={(id) => store.openThread(id)}
          onFork={thread.unmanaged ? undefined : () => void store.fork(tabId)}
        />
      )}
      {thread && (
        <AgentStrip
          agents={threadAgents}
          selectedId={selected ? selected.id : null}
          live={live}
          onSelect={(id) => store.selectAgent(tabId, id)}
        />
      )}
      {thread?.awaitingTrust && (
        <TrustBar disabled={!live} onTrust={() => void store.trustThread(tabId)} path={threadCwd(thread) ?? ""} />
      )}
      {permission && !thread?.awaitingTrust && <PermissionNotice permission={permission} />}
      <div className="flex min-h-0 flex-1">
        {thread?.unmanaged ? (
          <UnmanagedNotice thread={thread} disabled={!live} />
        ) : (
          <TerminalView
            threadId={tabId}
            focused={focused}
            stale={!live}
            footer={
              thread?.status === "exited" ? (
                <ExitedBar thread={thread} disabled={!live} onResume={() => void store.resumeThread(tabId)} />
              ) : undefined
            }
          />
        )}
        {selected && (
          <TranscriptPanel
            key={selected.id}
            agent={selected}
            messages={selected.agentId ? state.transcripts[selected.agentId] : undefined}
            error={selected.agentId ? state.transcriptErrors[selected.agentId] : undefined}
            live={live}
            onRetry={() => selected.agentId && void store.loadTranscriptById(selected.agentId)}
            onClose={() => store.selectAgent(tabId, null)}
          />
        )}
      </div>
    </section>
  );
}

/**
 * The folder-trust dialog is on screen (ADR 0001 D30). Never auto-accepted; one click is the human answer
 * (DECISIONS 2026-12-13, Q12). The TUI shows the same dialog and can answer too.
 */
function TrustBar({ path, disabled, onTrust }: { path: string; disabled: boolean; onTrust: () => void }) {
  return (
    <div
      role="alert"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-status-needs-input-border bg-status-needs-input-tint px-3 text-sm"
    >
      <FolderLock className="size-3.5 shrink-0 text-status-needs-input-dot" />
      <span className="shrink-0 font-medium text-status-needs-input-fg">Claude asks whether to trust this folder</span>
      <code className="min-w-0 truncate font-mono text-2xs text-text-secondary">{path}</code>
      <span className="ml-auto flex shrink-0 items-center gap-2">
        <span className="text-xs text-text-tertiary">or answer in the terminal</span>
        <Button
          size="sm"
          variant="primary"
          disabled={disabled}
          onClick={onTrust}
          title={disabled ? "Daemon offline" : undefined}
        >
          Trust folder
        </Button>
      </span>
    </div>
  );
}

/** Desktop has no permission card: the TUI prompt below answers it (patterns §11). */
function PermissionNotice({ permission }: { permission: PermissionRequest }) {
  return (
    <div
      role="status"
      className="flex h-8 shrink-0 items-center gap-2 border-b border-status-needs-input-border bg-status-needs-input-tint px-3 text-sm"
    >
      <ShieldQuestion className="size-3.5 shrink-0 text-status-needs-input-dot" />
      <span className="shrink-0 font-medium text-status-needs-input-fg">Permission for {permission.toolName}</span>
      {permission.summary && (
        <code className="min-w-0 truncate font-mono text-2xs text-text-secondary">{permission.summary}</code>
      )}
      <span className="ml-auto shrink-0 text-xs text-text-tertiary">Answer in the terminal below</span>
    </div>
  );
}

function ExitedBar({ thread, disabled, onResume }: { thread: Thread; disabled: boolean; onResume: () => void }) {
  const command = `claude --resume ${thread.activeSessionId ?? ""}`.trim();
  return (
    <TerminalBar>
      <span className="text-text-primary">Claude exited (code {thread.exitCode ?? "?"})</span>
      <span className="ml-auto flex items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(command)}>
          <Copy /> Copy <code className="font-mono">claude --resume</code> command
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={disabled}
          onClick={onResume}
          title={disabled ? "Daemon offline" : undefined}
        >
          Resume
        </Button>
      </span>
    </TerminalBar>
  );
}

/**
 * Sessions started outside ccx have no tmux window (principle 4, Q6): read-only until moved in. "Move into ccx"
 * resumes the session in a ccx window in the same folder; the daemon refuses while it still runs elsewhere.
 */
function UnmanagedNotice({ thread, disabled }: { thread: Thread; disabled: boolean }) {
  const [, store] = useApp();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const move = async (force: boolean) => {
    setBusy(true);
    setRefusal(await store.adoptThread(thread.id, force));
    setBusy(false);
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-surface-terminal p-8 text-center">
      <Eye className="size-5 text-text-tertiary" />
      <p className="ccx-text-heading">Started outside ccx</p>
      <p className="max-w-md text-md text-text-secondary">
        This session runs in another terminal. Quit it there (<code className="font-mono">/exit</code>), then move it
        into ccx to keep working on it here: same conversation, same folder, no worktree.
      </p>
      <code className="mt-1 rounded-sm border border-border-default bg-surface-sunken px-2 py-1 font-mono text-sm text-text-tertiary select-text">
        {threadCwd(thread)}
      </code>
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={disabled || busy} onClick={() => void move(false)}>
          <LogIn /> Move into ccx
        </Button>
        {refusal && /still running/.test(refusal) && (
          <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void move(true)}>
            Move anyway
          </Button>
        )}
      </div>
      {refusal && <p className="max-w-md text-sm text-status-needs-input-fg">{refusal}</p>}
    </div>
  );
}
