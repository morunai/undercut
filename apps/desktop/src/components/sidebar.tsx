import type { Agent, PermissionRequest } from "@ccx/protocol";
import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, Command as CommandIcon, Eye, Loader2, Pin, Plus } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import { cn, formatAgo, isMac } from "@/lib/utils";
import { useApp } from "@/state/context";
import { ConnectionDot } from "./connection-banner";
import { StatusDot, sentenceClass, statusSentence } from "./status";

/** Sidebar tree: Project → Thread → Fork (patterns §4). */
export function Sidebar({ inTauri }: { inTauri: boolean }) {
  const [state, store] = useApp();
  const now = useNow(30_000);
  const { projects, threads, agents, permissions } = state.daemon;
  const groups = useMemo(() => buildProjectTree(projects, threads), [projects, threads]);
  const running = useMemo(() => countRunning(agents), [agents]);
  const permissionByThread = useMemo(() => byThread(permissions), [permissions]);
  const active = store.activeThreadId();
  const visible = new Set(state.ui.panes.filter(Boolean));
  const live = state.connection.status === "open";

  return (
    <aside
      className="flex w-(--ccx-layout-sidebar-width) shrink-0 flex-col border-r border-border-subtle bg-surface-sidebar"
      aria-label="Projects and threads"
    >
      <div
        data-tauri-drag-region
        className={cn("flex h-(--ccx-layout-tab-bar-height) shrink-0 items-center gap-2 px-3", inTauri && "pl-20")}
      >
        <span className="font-mono text-md font-semibold tracking-tight text-text-primary">ccx</span>
        <button
          type="button"
          onClick={() => store.setPaletteOpen(true)}
          className="ml-auto flex h-(--ccx-size-control-xs) items-center gap-1.5 rounded-sm border border-border-default px-2 text-sm text-text-tertiary hover:border-border-strong hover:text-text-secondary"
        >
          Jump to…
          <kbd className="flex items-center font-mono">{isMac ? <CommandIcon className="size-2.5" /> : "Ctrl+"}K</kbd>
        </button>
      </div>

      <nav className={cn("min-h-0 flex-1 overflow-y-auto px-1.5 pb-3", !live && "opacity-(--ccx-opacity-stale)")}>
        {groups.length === 0 && <p className="px-2 py-6 text-center text-sm text-text-tertiary">No projects</p>}
        {groups.map(({ project, roots, needsInputCount }) => {
          const open = !state.ui.collapsedProjects.includes(project.id);
          const rows = flattenTree(roots);
          const anyWorking = rows.some((r) => r.thread.status === "working");
          return (
            <Collapsible.Root
              key={project.id}
              open={open}
              onOpenChange={() => store.toggleProject(project.id)}
              className="mt-2"
            >
              <div className="group flex h-(--ccx-layout-sidebar-row-height) items-center rounded-sm pr-1 hover:bg-fill-hover">
                <Collapsible.Trigger className="flex h-full min-w-0 flex-1 items-center gap-1 pl-1 text-left">
                  <ChevronRight
                    className={cn(
                      "size-3.5 shrink-0 text-text-tertiary transition-transform duration-collapse",
                      open && "rotate-90",
                    )}
                  />
                  <span className="truncate text-base font-medium text-text-secondary">{project.name}</span>
                  {needsInputCount > 0 && (
                    <span
                      className="ml-1 rounded-full border border-status-needs-input-border bg-status-needs-input-tint px-1.5 font-mono text-2xs text-status-needs-input-fg"
                      title={`${needsInputCount} need input`}
                    >
                      {needsInputCount}
                    </span>
                  )}
                  {anyWorking && live && (
                    <Loader2 className="ml-1 size-3 animate-spin text-status-working-dot" aria-label="Working" />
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
                    const sentence = statusSentence(thread, permissionByThread.get(thread.id), n);
                    return (
                      <li key={thread.id}>
                        <button
                          type="button"
                          onClick={() => store.openThread(thread.id)}
                          aria-current={isActive ? "true" : undefined}
                          title={thread.status === "dormant" ? "Resumes when opened" : undefined}
                          className={cn(
                            "flex min-h-(--ccx-layout-sidebar-row-height) w-full items-center gap-2 rounded-sm py-1 pr-2 text-left",
                            isActive
                              ? "bg-fill-selected font-medium text-text-primary"
                              : "text-text-secondary hover:bg-fill-hover hover:text-text-primary",
                          )}
                          style={{ paddingLeft: 8 + depth * 12 }}
                        >
                          {depth > 0 && <span className="text-text-tertiary">↳</span>}
                          <StatusDot status={thread.status} live={live} />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="flex min-w-0 items-center gap-1 text-md">
                              <span className="truncate">{thread.title}</span>
                              {thread.pinned && (
                                <Pin className="size-3 shrink-0 text-text-tertiary" aria-label="Pinned" />
                              )}
                              {thread.unmanaged && (
                                <Eye
                                  className="size-3 shrink-0 text-text-tertiary"
                                  aria-label="Started outside ccx (read-only)"
                                />
                              )}
                            </span>
                            {sentence && (
                              <span className={cn("truncate text-xs font-normal", sentenceClass(sentence.status))}>
                                {sentence.text}
                              </span>
                            )}
                          </span>
                          {n > 0 ? (
                            <span
                              className="rounded-full bg-fill-selected px-1.5 font-mono text-2xs text-text-secondary"
                              title={`${n} running in background`}
                            >
                              {n}
                            </span>
                          ) : (
                            <span className="shrink-0 font-mono text-2xs font-normal text-text-tertiary">
                              {formatAgo(thread.updatedAt, now)}
                            </span>
                          )}
                          {visible.has(thread.id) && !isActive && (
                            <span className="size-1 rounded-full bg-text-tertiary" title="Visible in split" />
                          )}
                        </button>
                      </li>
                    );
                  })}
                  {rows.length === 0 && (
                    <li className="py-1 pl-7 text-sm text-text-tertiary">No threads · New thread</li>
                  )}
                </ul>
              </Collapsible.Content>
            </Collapsible.Root>
          );
        })}
      </nav>

      <footer className="flex h-8 shrink-0 items-center gap-2 border-t border-border-subtle px-3 text-sm text-text-tertiary">
        <ConnectionDot status={state.connection.status} />
        <span>daemon · {state.connection.status === "open" ? "connected" : state.connection.status}</span>
        <span className="ml-auto font-mono">{store.client.kind}</span>
      </footer>
    </aside>
  );
}

function countRunning(agents: Agent[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of agents) {
    if (a.kind === "subagent" && (a.status === "running" || a.status === "starting")) {
      m.set(a.threadId, (m.get(a.threadId) ?? 0) + 1);
    }
  }
  return m;
}

function byThread(permissions: PermissionRequest[]): Map<string, PermissionRequest> {
  const m = new Map<string, PermissionRequest>();
  for (const p of permissions) if (!m.has(p.threadId)) m.set(p.threadId, p);
  return m;
}
