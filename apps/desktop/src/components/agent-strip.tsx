import type { Agent } from "@ccx/protocol";
import { SquareTerminal } from "lucide-react";
import { useNow } from "@/hooks/use-now";
import { cn, formatElapsed } from "@/lib/utils";
import { AgentStatusIcon } from "./status";

const ORDER: Record<Agent["status"], number> = {
  running: 0,
  starting: 1,
  interrupted: 2,
  stopped: 3,
  failed: 4,
  done: 5,
};

/** Subagents by status (running → starting → interrupted → stopped → failed → done), newest first within a group. */
export function orderAgents(agents: Agent[]): Agent[] {
  return [...agents].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.startedAt - a.startedAt);
}

/**
 * Agent strip (SPEC §5, patterns §7): [main] + one chip per subagent. Shells live in the background panel.
 * Selecting a subagent opens its read-only transcript beside the terminal; the terminal never changes.
 */
export function AgentStrip({
  agents,
  selectedId,
  live,
  onSelect,
}: {
  agents: Agent[];
  selectedId: string | null;
  live: boolean;
  onSelect: (agentId: string | null) => void;
}) {
  const now = useNow();
  const subagents = orderAgents(agents.filter((a) => a.kind === "subagent"));
  return (
    <div
      role="tablist"
      aria-label="Agents"
      className={cn(
        "flex h-(--ccx-layout-agent-strip-height) shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-surface-base px-2",
        !live && "opacity-(--ccx-opacity-stale)",
      )}
    >
      <Chip selected={selectedId === null} onClick={() => onSelect(null)}>
        <SquareTerminal className="size-3.5 text-text-secondary" />
        main
      </Chip>
      {subagents.length > 0 && <span className="mx-1 h-3.5 w-px shrink-0 bg-border-default" />}
      {subagents.map((a) => (
        <Chip
          key={a.id}
          selected={selectedId === a.id}
          running={a.status === "running"}
          onClick={() => onSelect(selectedId === a.id ? null : a.id)}
        >
          <span className="flex size-4 items-center justify-center rounded-xs bg-fill-selected font-mono text-2xs text-text-secondary uppercase">
            {(a.agentType ?? a.label).slice(0, 1)}
          </span>
          <span className="max-w-(--ccx-layout-agent-strip-chip-label-max) truncate">{a.label}</span>
          {a.status === "running" && (
            <span className="font-mono text-2xs text-text-tertiary tabular-nums">
              {formatElapsed(a.startedAt, live ? now : (a.turnEndedAt ?? now))}
            </span>
          )}
          <AgentStatusIcon status={a.status} live={live} />
        </Chip>
      ))}
    </div>
  );
}

function Chip({
  selected,
  running,
  onClick,
  children,
}: {
  selected: boolean;
  running?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        "flex h-(--ccx-layout-agent-strip-chip-height) shrink-0 items-center gap-1.5 rounded-sm border px-2 text-sm transition-colors duration-fast",
        running ? "bg-accent-tint" : "bg-transparent",
        selected
          ? "border-accent-default text-text-primary"
          : "border-transparent text-text-secondary hover:bg-fill-hover hover:text-text-primary",
      )}
    >
      {children}
    </button>
  );
}
