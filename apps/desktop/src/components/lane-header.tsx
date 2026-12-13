import type { Lane } from "@ccx/protocol";
import { AlertTriangle, GitBranch, SquareTerminal } from "lucide-react";
import { laneLabel, liveConflictThreads, shortPath } from "@/lib/lanes";
import { useApp } from "@/state/context";

/**
 * Header of a lane shell pane (ADR 0003). The shell is the user's `$SHELL -l` in a worktree the session created, in
 * its own tmux window named by the lane id: a plain terminal for git, tests or a dev server next to the claude tab;
 * ccx never runs anything in it. Shows repo @ branch, base, dirty, the owning thread and the
 * "two live threads use this worktree" warning.
 */
export function LaneHeader({ lane }: { lane: Lane }) {
  const [state, store] = useApp();
  const owner = state.daemon.threads.find((t) => t.id === lane.threadId);
  const conflict = liveConflictThreads(state.laneConflicts[lane.id], state.daemon.threads);

  return (
    <div className="@container flex h-(--ccx-layout-statusline-height) shrink-0 items-center gap-3 overflow-hidden border-b border-border-subtle bg-surface-base px-3 font-mono text-2xs whitespace-nowrap">
      <span className="flex min-w-0 items-center gap-1.5 overflow-hidden font-sans text-sm">
        <SquareTerminal className="size-3.5 shrink-0 text-text-tertiary" />
        <span className="shrink-0 text-text-secondary">Shell</span>
        <span className="flex min-w-24 items-center gap-1 text-text-primary">
          <GitBranch className="size-3 shrink-0 text-text-tertiary" />
          <span className="truncate">{laneLabel(lane)}</span>
        </span>
        {lane.dirty && (
          <span className="flex shrink-0 items-center gap-1 text-text-tertiary" title="Uncommitted changes">
            <span className="size-1.5 rounded-full bg-status-needs-input-dot" />
            <span className="hidden @3xl:inline">modified</span>
          </span>
        )}
        {lane.base && <span className="hidden shrink-0 text-text-tertiary @3xl:inline">from {lane.base}</span>}
      </span>
      <span className="hidden min-w-0 truncate text-text-tertiary @3xl:block" title={lane.worktreePath}>
        {shortPath(lane.worktreePath)}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-3 font-sans text-sm">
        {conflict.length > 0 && (
          <span
            data-testid="lane-conflict"
            className="flex items-center gap-1 text-status-needs-input-fg"
            title={`Used by: ${conflict.map((t) => t.title).join(", ")}`}
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="hidden @2xl:inline">{conflict.length} live threads use this worktree</span>
            <span className="@2xl:hidden">{conflict.length} threads</span>
          </span>
        )}
        {owner ? (
          <button
            type="button"
            className="max-w-48 truncate text-text-link hover:underline"
            onClick={() => store.openThread(owner.id)}
            title="Thread whose session made this lane"
          >
            {owner.title}
          </button>
        ) : (
          <span className="text-text-tertiary">unattributed</span>
        )}
      </span>
    </div>
  );
}
