import type { Agent, Thread } from "@ccx/protocol";
import { Check, Square, SquareTerminal, X } from "lucide-react";
import { useMemo } from "react";
import { Hint } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { isLive, summarizeBackground } from "@/lib/background";
import { cn, formatElapsed } from "@/lib/utils";
import { useApp } from "@/state/context";
import { AgentStatusIcon } from "./status";

/**
 * Background panel (SPEC §5, patterns §9): running subagents and shells with elapsed time, finished/failed
 * counts, and tasks interrupted by a crash or stopped (SPEC §4.6). Stopping a single task is "Later".
 */
export function BackgroundPanel() {
  const [state, store] = useApp();
  const now = useNow();
  const { agents, threads } = state.daemon;
  const scope = state.ui.backgroundScope;
  const activeId = store.activeThreadId();
  const live = state.connection.status === "open";
  const scoped = useMemo(
    () => (scope === "thread" ? agents.filter((a) => a.threadId === activeId) : agents),
    [agents, scope, activeId],
  );
  const summary = summarizeBackground(scoped);
  const byId = new Map(threads.map((t) => [t.id, t]));

  const openAgent = (a: Agent) => {
    store.openThread(a.threadId);
    if (a.kind === "subagent") store.selectAgent(a.threadId, a.id);
  };

  return (
    <aside
      aria-label="Background tasks"
      className="flex w-(--ccx-layout-background-panel-width) shrink-0 flex-col border-l border-border-subtle bg-surface-panel"
    >
      <div className="flex h-(--ccx-layout-tab-bar-height) shrink-0 items-center gap-2 border-b border-border-subtle px-3">
        <span className="shrink-0 text-sm font-medium text-text-secondary">Background</span>
        <span className="min-w-0 truncate font-mono text-2xs whitespace-nowrap text-text-tertiary">
          <span className={cn(summary.running.length > 0 && "text-status-working-fg")}>
            {summary.running.length} running
          </span>
          {" · "}
          {summary.finished} ✓{" · "}
          <span className={cn(summary.failed > 0 && "text-status-failed-fg")}>{summary.failed} ✕</span>
        </span>
        <div
          role="radiogroup"
          aria-label="Scope"
          className="ml-auto flex shrink-0 rounded-sm border border-border-default p-px text-2xs whitespace-nowrap"
        >
          {(["thread", "all"] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              onClick={() => store.setBackgroundScope(s)}
              className={cn(
                "rounded-xs px-1.5 py-0.5",
                scope === s ? "bg-fill-selected text-text-primary" : "text-text-tertiary hover:text-text-secondary",
              )}
            >
              {s === "thread" ? "Thread" : "All"}
            </button>
          ))}
        </div>
      </div>

      <div className={cn("min-h-0 flex-1 overflow-y-auto px-1.5 py-2", !live && "opacity-(--ccx-opacity-stale)")}>
        <SectionLabel>Running · {summary.running.length}</SectionLabel>
        {summary.running.length === 0 && <p className="px-2 py-1 text-sm text-text-tertiary">Nothing running</p>}
        <ul className="space-y-px">
          {summary.running.map((a) => (
            <AgentRow
              key={a.id}
              agent={a}
              thread={scope === "all" ? byId.get(a.threadId) : undefined}
              now={live ? now : undefined}
              onOpen={() => openAgent(a)}
            />
          ))}
        </ul>

        {summary.interrupted.length > 0 && (
          <>
            <SectionLabel className="mt-3">Interrupted · {summary.interrupted.length}</SectionLabel>
            <p className="px-2 pb-1 text-xs leading-snug text-text-tertiary">
              Process ended during recovery or was stopped.
            </p>
            <ul className="space-y-px">
              {summary.interrupted.map((a) => (
                <AgentRow
                  key={a.id}
                  agent={a}
                  thread={scope === "all" ? byId.get(a.threadId) : undefined}
                  now={undefined}
                  onOpen={() => openAgent(a)}
                />
              ))}
            </ul>
          </>
        )}
      </div>

      <footer className="flex shrink-0 items-center gap-3 border-t border-border-subtle px-3 py-2 text-sm text-text-secondary">
        <span className="flex items-center gap-1" aria-label={`${summary.finished} finished`}>
          <Check className="size-3.5 text-status-done-dot" strokeWidth={3} /> finished ({summary.finished})
        </span>
        <span className="flex items-center gap-1" aria-label={`${summary.failed} failed`}>
          <X className="size-3.5 text-status-failed-dot" strokeWidth={3} /> failed ({summary.failed})
        </span>
      </footer>
    </aside>
  );
}

function SectionLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("px-2 pb-1 ccx-text-eyebrow text-text-tertiary uppercase", className)}>{children}</div>;
}

function AgentRow({
  agent: a,
  thread,
  now,
  onOpen,
}: {
  agent: Agent;
  thread: Thread | undefined;
  /** undefined = frozen (not live, or daemon down): timers never tick on stale data. */
  now: number | undefined;
  onOpen: () => void;
}) {
  const end = a.endedAt ?? (isLive(a) ? now : undefined);
  const elapsed = end === undefined ? "" : formatElapsed(a.startedAt, end);
  return (
    <li className="group flex h-(--ccx-layout-background-panel-row-height) items-center gap-1 rounded-sm pr-1 hover:bg-fill-hover">
      <button type="button" onClick={onOpen} className="flex h-full min-w-0 flex-1 items-center gap-2 pl-2 text-left">
        {a.kind === "shell" ? (
          <SquareTerminal className="size-3.5 shrink-0 text-text-secondary" aria-label="Shell" />
        ) : (
          <span
            className="flex size-3.5 shrink-0 items-center justify-center text-text-secondary"
            aria-label="Subagent"
          >
            ◇
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className={cn("truncate text-md text-text-primary", a.kind === "shell" && "font-mono text-sm")}>
            {a.label}
          </span>
          {thread && <span className="truncate text-2xs text-text-tertiary">{thread.title}</span>}
        </span>
        <span className="shrink-0 font-mono text-2xs text-text-tertiary tabular-nums">{elapsed}</span>
        {a.status !== "running" && <AgentStatusIcon status={a.status} />}
      </button>
      {isLive(a) && (
        <Hint label="Stopping a single task is not available yet" side="left">
          {/* Disabled buttons swallow pointer events; the span keeps the tooltip working. */}
          <span tabIndex={0} className="flex">
            <button
              type="button"
              disabled
              aria-label={`Stop ${a.label} (not available yet)`}
              className="flex size-5 items-center justify-center rounded-xs border border-border-default text-text-tertiary opacity-(--ccx-opacity-disabled)"
            >
              <Square className="size-2.5" />
            </button>
          </span>
        </Hint>
      )}
    </li>
  );
}
