import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, Command as CommandIcon, Plus } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/tooltip";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import { cn, isMac } from "@/lib/utils";
import type { Agent } from "@/protocol/types";
import { useApp } from "@/state/context";
import { ConnectionDot } from "./connection-banner";
import { StatusDot } from "./status";

export function Sidebar({ inTauri }: { inTauri: boolean }) {
  const [state, store] = useApp();
  const { projects, threads, agents } = state.daemon;
  const groups = useMemo(() => buildProjectTree(projects, threads), [projects, threads]);
  const running = useMemo(() => countRunning(agents), [agents]);
  const active = store.activeThreadId();
  const visible = new Set(state.ui.panes.filter(Boolean));

  return (
    <aside className="flex w-(--sidebar-width) shrink-0 flex-col border-r border-border bg-surface" aria-label="Projects and threads">
      <div
        data-tauri-drag-region
        className={cn("flex h-(--titlebar-height) shrink-0 items-center gap-2 px-3", inTauri && "pl-20")}
      >
        <span className="font-mono text-sm font-semibold tracking-tight text-foreground">ccx</span>
        <button
          type="button"
          onClick={() => store.setPaletteOpen(true)}
          className="ml-auto flex h-6 items-center gap-1.5 rounded-md border border-border px-2 text-2xs text-subtle-foreground hover:border-border-strong hover:text-muted-foreground"
        >
          Jump to…
          <kbd className="flex items-center font-mono">
            {isMac ? <CommandIcon className="size-2.5" /> : "Ctrl+"}K
          </kbd>
        </button>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        {groups.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-subtle-foreground">No projects</p>
        )}
        {groups.map(({ project, roots, needsInputCount }) => {
          const open = !state.ui.collapsedProjects.includes(project.id);
          const rows = flattenTree(roots);
          return (
            <Collapsible.Root key={project.id} open={open} onOpenChange={() => store.toggleProject(project.id)} className="mt-2">
              <div className="group flex h-7 items-center rounded-md pr-1 hover:bg-accent/60">
                <Collapsible.Trigger className="flex h-full min-w-0 flex-1 items-center gap-1 pl-1 text-left">
                  <ChevronRight
                    className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")}
                  />
                  <span className="truncate text-xs font-medium text-muted-foreground">{project.name}</span>
                  {!open && needsInputCount > 0 && (
                    <span
                      className="ml-1 rounded-full bg-warning-soft px-1.5 font-mono text-2xs text-status-needs-input"
                      title={`${needsInputCount} need input`}
                    >
                      {needsInputCount}
                    </span>
                  )}
                </Collapsible.Trigger>
                <Hint label={`New thread in ${project.name}`} side="right">
                  <Button
                    size="icon-sm"
                    aria-label={`New thread in ${project.name}`}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => void store.createThread(project.id)}
                  >
                    <Plus />
                  </Button>
                </Hint>
              </div>
              <Collapsible.Content>
                <ul className="mt-0.5 space-y-px">
                  {rows.map(({ thread, depth }) => {
                    const isActive = thread.id === active;
                    const n = running.get(thread.id) ?? 0;
                    return (
                      <li key={thread.id}>
                        <button
                          type="button"
                          onClick={() => store.openThread(thread.id)}
                          aria-current={isActive ? "true" : undefined}
                          className={cn(
                            "flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-sm",
                            isActive
                              ? "bg-accent text-foreground"
                              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                          )}
                          style={{ paddingLeft: 8 + depth * 14 }}
                        >
                          {depth > 0 && <span className="text-subtle-foreground">↳</span>}
                          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                          {n > 0 && (
                            <span className="font-mono text-2xs text-subtle-foreground" title={`${n} running in background`}>
                              {n}
                            </span>
                          )}
                          {visible.has(thread.id) && !isActive && (
                            <span className="size-1 rounded-full bg-subtle-foreground" title="Visible in split" />
                          )}
                          <StatusDot status={thread.status} />
                        </button>
                      </li>
                    );
                  })}
                  {rows.length === 0 && <li className="py-1 pl-7 text-xs text-subtle-foreground">No threads</li>}
                </ul>
              </Collapsible.Content>
            </Collapsible.Root>
          );
        })}
      </nav>

      <footer className="flex h-8 shrink-0 items-center gap-2 border-t border-border px-3 text-2xs text-subtle-foreground">
        <ConnectionDot status={state.connection.status} />
        <span>daemon · {state.connection.status === "open" ? "connected" : state.connection.status}</span>
        {import.meta.env.VITE_CCX_DAEMON_URL ? null : <span className="ml-auto font-mono">mock</span>}
      </footer>
    </aside>
  );
}

function countRunning(agents: Agent[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of agents) if (a.status === "running") m.set(a.threadId, (m.get(a.threadId) ?? 0) + 1);
  return m;
}
