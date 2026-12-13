import { Columns2, FolderPlus, GitBranch, GitFork, PanelRight, Plus, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { isWorkspace, laneLabel } from "@/lib/lanes";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import { isMac } from "@/lib/utils";
import { useApp } from "@/state/context";
import { StatusDot, THREAD_STATUS_LABEL } from "./status";

const mod = isMac ? "⌘" : "Ctrl+";

/** Cmd+K (SPEC §5): jump to any thread across projects, open a lane shell, plus a few actions. */
export function CommandPalette() {
  const [state, store] = useApp();
  const { projects, threads, lanes } = state.daemon;
  const groups = useMemo(() => buildProjectTree(projects, threads), [projects, threads]);
  const active = store.activeThread();
  const activeProject = projects.find((p) => p.id === (active?.projectId ?? projects[0]?.id));

  const run = (fn: () => void) => {
    store.setPaletteOpen(false);
    fn();
  };

  return (
    <CommandDialog open={state.ui.paletteOpen} onOpenChange={(o) => store.setPaletteOpen(o)} title="Command palette">
      <CommandInput placeholder="Jump to a thread or run an action…" />
      <CommandList>
        <CommandEmpty>No matching threads or actions.</CommandEmpty>
        {groups.map(({ project, roots }) => {
          const rows = flattenTree(roots);
          if (rows.length === 0) return null;
          return (
            <CommandGroup key={project.id} heading={project.name}>
              {rows.map(({ thread, depth }) => (
                <CommandItem
                  key={thread.id}
                  value={thread.id}
                  keywords={[thread.title, project.name, thread.branch ?? "", THREAD_STATUS_LABEL[thread.status]]}
                  onSelect={() => run(() => store.openThread(thread.id))}
                >
                  <StatusDot status={thread.status} />
                  <span style={{ paddingLeft: depth * 12 }} className="truncate">
                    {depth > 0 && <span className="mr-1 text-text-tertiary">↳</span>}
                    {thread.title}
                  </span>
                  <span className="truncate text-2xs text-text-tertiary in-data-[selected=true]:text-text-secondary">
                    {thread.statusNote}
                  </span>
                  <CommandShortcut>{THREAD_STATUS_LABEL[thread.status]}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          );
        })}
        {lanes && lanes.length > 0 && (
          <CommandGroup heading="Lanes">
            {lanes.map((lane) => {
              const owner = threads.find((t) => t.id === lane.threadId);
              return (
                <CommandItem
                  key={lane.id}
                  value={lane.id}
                  keywords={["shell", "lane", laneLabel(lane), lane.branch, owner?.title ?? "unattributed"]}
                  onSelect={() => run(() => void store.openLaneShell(lane.id))}
                >
                  <GitBranch /> <span className="truncate">Shell in {laneLabel(lane)}</span>
                  <span className="truncate text-2xs text-text-tertiary in-data-[selected=true]:text-text-secondary">
                    {owner?.title ?? "unattributed"}
                  </span>
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}
        <CommandSeparator />
        <CommandGroup heading="Actions">
          <CommandItem
            value="action:new-thread"
            keywords={["new thread", "create"]}
            disabled={projects.length === 0}
            onSelect={() => run(() => void store.createThread())}
          >
            <Plus /> New thread
            {active ? ` in ${projects.find((p) => p.id === active.projectId)?.name ?? "project"}` : ""}
          </CommandItem>
          <CommandItem
            value="action:new-worktree-thread"
            keywords={["new thread in worktree", "branch", "isolated", "agent"]}
            disabled={projects.length === 0 || isWorkspace(activeProject)}
            onSelect={() => run(() => void store.createThread(undefined, { worktree: true }))}
          >
            <GitBranch /> New thread in a worktree
            {activeProject ? ` of ${activeProject.name}` : ""}
          </CommandItem>
          <CommandItem
            value="action:add-project"
            keywords={["add project", "register folder", "repository", "workspace"]}
            onSelect={() => run(() => void store.requestAddProject())}
          >
            <FolderPlus /> Add project…
          </CommandItem>
          <CommandItem
            value="action:fork"
            keywords={["fork current thread", "branch"]}
            disabled={!active}
            onSelect={() => run(() => void store.forkActive())}
          >
            <GitFork /> Fork current thread{active ? ` (${active.title})` : ""}
          </CommandItem>
          <CommandItem
            value="action:split"
            keywords={["toggle split view", "side by side"]}
            onSelect={() => run(() => store.toggleSplit())}
          >
            <Columns2 /> {state.ui.split ? "Close split" : "Split view"}
            <CommandShortcut>{mod}\</CommandShortcut>
          </CommandItem>
          <CommandItem
            value="action:background"
            keywords={["toggle background panel", "tasks"]}
            onSelect={() => run(() => store.toggleBackground())}
          >
            <PanelRight /> Toggle background panel
            <CommandShortcut>{mod}B</CommandShortcut>
          </CommandItem>
          {state.connection.status !== "open" && (
            <CommandItem
              value="action:reconnect"
              keywords={["reconnect daemon", "retry"]}
              onSelect={() => run(() => store.reconnect())}
            >
              <RefreshCw /> Reconnect to daemon
            </CommandItem>
          )}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
