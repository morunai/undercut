import { Columns2, PanelRight, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/tooltip";
import { forkBreadcrumb, forkOrigin } from "@/lib/tree";
import { cn, isMac } from "@/lib/utils";
import { useApp } from "@/state/context";
import { StatusDot } from "./status";

const mod = isMac ? "⌘" : "Ctrl+";

/**
 * Tabs belong to threads (SPEC §0.5, §5; patterns §5). The active tab takes the terminal surface so it joins the
 * terminal; fork tabs carry "branched from <parent> · msg #N". Alt-click opens a tab in the split pane.
 */
export function TabBar({ inTauri }: { inTauri: boolean }) {
  const [state, store] = useApp();
  const { threads, projects } = state.daemon;
  const { openTabs, panes, split, focusedPane, backgroundOpen } = state.ui;
  const active = panes[focusedPane];
  const live = state.connection.status === "open";

  return (
    <div
      data-tauri-drag-region={inTauri ? true : undefined}
      className="flex h-(--ccx-layout-tab-bar-height) shrink-0 items-stretch border-b border-border-subtle bg-surface-base"
    >
      <div
        role="tablist"
        aria-label="Thread tabs"
        className="flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto px-1"
      >
        {openTabs.map((id) => {
          const thread = threads.find((t) => t.id === id);
          if (!thread) return null;
          const crumb = forkBreadcrumb(thread, threads);
          const origin = forkOrigin(thread, threads);
          const isActive = id === active;
          const inOtherPane = split && !isActive && panes.includes(id);
          return (
            <div
              key={id}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              title={crumb ?? thread.statusNote ?? thread.title}
              onClick={(e) => store.openThread(id, { inSplit: e.altKey })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") store.openThread(id);
              }}
              onAuxClick={(e) => {
                if (e.button === 1) store.closeTab(id);
              }}
              className={cn(
                "group relative flex h-[calc(var(--ccx-layout-tab-bar-height)-4px)] max-w-(--ccx-layout-tab-bar-tab-max-width) min-w-28 shrink-0 cursor-default items-center gap-2 rounded-t-sm pr-1.5 pl-2.5",
                isActive
                  ? "bg-surface-terminal text-text-primary"
                  : "text-text-secondary hover:bg-fill-hover hover:text-text-primary",
                inOtherPane && "bg-fill-hover",
              )}
            >
              <StatusDot status={thread.status} live={live} />
              <span className="flex min-w-0 flex-1 flex-col justify-center leading-none">
                <span className="truncate text-sm font-medium">
                  {thread.kind === "fork" && <span className="mr-1 text-text-tertiary">↳</span>}
                  {thread.title}
                </span>
                {origin ? (
                  // The parent title truncates; "msg #N" always stays visible.
                  <span className="mt-0.5 flex min-w-0 text-2xs text-text-tertiary">
                    <span className="truncate">{origin.from}</span>
                    {origin.at && <span className="shrink-0 font-mono whitespace-pre"> · {origin.at}</span>}
                  </span>
                ) : (
                  thread.statusNote && (
                    <span className="mt-0.5 truncate text-2xs text-text-tertiary">{thread.statusNote}</span>
                  )
                )}
              </span>
              <button
                type="button"
                aria-label={`Close ${thread.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  store.closeTab(id);
                }}
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-xs text-text-tertiary hover:bg-fill-pressed hover:text-text-primary focus-visible:opacity-100",
                  isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                )}
              >
                <X className="size-3" />
              </button>
            </div>
          );
        })}
        <Hint label={`New thread (${mod}N)`}>
          <Button
            size="icon"
            aria-label="New thread"
            className="mb-0.5 self-center"
            disabled={projects.length === 0}
            onClick={() => void store.createThread()}
          >
            <Plus />
          </Button>
        </Hint>
      </div>
      <div className="flex shrink-0 items-center gap-0.5 px-1.5">
        <Hint label={`${split ? "Close split" : "Split view"} (${mod}\\)`}>
          <Button
            size="icon"
            aria-label="Toggle split view"
            aria-pressed={split}
            onClick={() => store.toggleSplit()}
            className={cn(split && "text-text-primary")}
          >
            <Columns2 />
          </Button>
        </Hint>
        <Hint label={`Background panel (${mod}B)`}>
          <Button
            size="icon"
            aria-label="Toggle background panel"
            aria-pressed={backgroundOpen}
            onClick={() => store.toggleBackground()}
            className={cn(backgroundOpen && "text-text-primary")}
          >
            <PanelRight />
          </Button>
        </Hint>
      </div>
    </div>
  );
}
