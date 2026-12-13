import { Check, Square, SquareTerminal, X } from "lucide-react";
import { useMemo } from "react";
import { Hint } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { summarizeBackground } from "@/lib/background";
import { cn, formatElapsed } from "@/lib/utils";
import type { Agent, Thread } from "@/protocol/types";
import { useApp } from "@/state/context";
import { AgentStatusIcon } from "./status";

/**
 * Background panel (SPEC §5): running subagents and shells with elapsed time, finished/failed
 * counts, and tasks interrupted by a crash (SPEC §4.6). Stopping a single task is "Later".
 */
export function BackgroundPanel() {
  const [state, store] = useApp();
  const now = useNow();
  const { agents, threads } = state.daemon;
  const scope = state.ui.backgroundScope;
  const activeId = store.activeThreadId();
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
    <aside aria-label="Background tasks" className="flex w-(--background-panel-width) shrink-0 flex-col border-l border-border bg-surface">
      <div className="flex h-(--tabbar-height) shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="text-xs font-medium text-muted-foreground">Background</span>
        <div role="radiogroup" aria-label="Scope" className="ml-auto flex rounded-md border border-border p-px text-2xs">
          {(["thread", "all"] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              onClick={() => store.setBackgroundScope(s)}
              className={cn(
                "rounded-[4px] px-1.5 py-0.5",
                scope === s ? "bg-surface-raised text-foreground" : "text-subtle-foreground hover:text-muted-foreground",
              )}
            >
              {s === "thread" ? "This thread" : "All"}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        <SectionLabel>Running · {summary.running.length}</SectionLabel>
        {summary.running.length === 0 && <p className="px-2 py-1 text-xs text-subtle-foreground">Nothing running.</p>}
        <ul className="space-y-px">
          {summary.running.map((a) => (
            <AgentRow key={a.id} agent={a} thread={scope === "all" ? byId.get(a.threadId) : undefined} now={now} onOpen={() => openAgent(a)} />
          ))}
        </ul>

        {summary.interrupted.length > 0 && (
          <>
            <SectionLabel className="mt-3">Interrupted · {summary.interrupted.length}</SectionLabel>
            <p className="px-2 pb-1 text-2xs leading-snug text-subtle-foreground">
              Lost when the session restarted. Ask Claude to re-run them if still needed.
            </p>
            <ul className="space-y-px">
              {summary.interrupted.map((a) => (
                <AgentRow key={a.id} agent={a} thread={scope === "all" ? byId.get(a.threadId) : undefined} now={now} onOpen={() => openAgent(a)} />
              ))}
            </ul>
          </>
        )}
      </div>

      <footer className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-1" aria-label={`${summary.finished} finished`}>
          <Check className="size-3.5 text-status-done" strokeWidth={3} /> finished ({summary.finished})
        </span>
        <span className="flex items-center gap-1" aria-label={`${summary.failed} failed`}>
          <X className="size-3.5 text-status-failed" strokeWidth={3} /> failed ({summary.failed})
        </span>
      </footer>
    </aside>
  );
}

function SectionLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("px-2 pb-1 text-2xs font-medium tracking-wide text-subtle-foreground uppercase", className)}>{children}</div>;
}

function AgentRow({ agent: a, thread, now, onOpen }: { agent: Agent; thread: Thread | undefined; now: number; onOpen: () => void }) {
  // Only running tasks keep counting; a finished/interrupted task without endedAt shows no duration.
  const end = a.endedAt ? Date.parse(a.endedAt) : a.status === "running" ? now : undefined;
  const elapsed = end === undefined ? "" : formatElapsed(a.startedAt, end);
  return (
    <li className="group flex h-8 items-center gap-1 rounded-md pr-1 hover:bg-accent/60">
      <button type="button" onClick={onOpen} className="flex h-full min-w-0 flex-1 items-center gap-2 pl-2 text-left">
        {a.kind === "shell" ? (
          <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-label="Shell" />
        ) : (
          <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground" aria-label="Subagent">
            ◇
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className={cn("truncate text-sm", a.kind === "shell" && "font-mono text-xs")}>{a.label}</span>
          {thread && <span className="truncate text-2xs text-subtle-foreground">{thread.title}</span>}
        </span>
        <span className="shrink-0 font-mono text-2xs text-subtle-foreground tabular-nums">{elapsed}</span>
        {a.status !== "running" && <AgentStatusIcon status={a.status} />}
      </button>
      {a.status === "running" && (
        <Hint label="Stopping a single task is not available yet" side="left">
          {/* Disabled buttons swallow pointer events; the span keeps the tooltip working. */}
          <span tabIndex={0} className="flex">
            <button
              type="button"
              disabled
              aria-label={`Stop ${a.label} (not available yet)`}
              className="flex size-5 items-center justify-center rounded border border-border text-subtle-foreground opacity-60"
            >
              <Square className="size-2.5" />
            </button>
          </span>
        </Hint>
      )}
    </li>
  );
}
