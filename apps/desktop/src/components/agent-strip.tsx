import { useNow } from "@/hooks/use-now";
import { cn, formatElapsed } from "@/lib/utils";
import type { Agent } from "@/protocol/types";
import { AgentStatusIcon } from "./status";

const ORDER: Record<Agent["status"], number> = { running: 0, interrupted: 1, failed: 2, done: 3 };

/** Subagents first by status (running → interrupted → failed → done), newest first within a group. */
export function orderAgents(agents: Agent[]): Agent[] {
  return [...agents].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.startedAt.localeCompare(a.startedAt));
}

/**
 * Agent strip (SPEC §5): [● main] + one chip per subagent. Shells live in the background panel.
 * Selecting a subagent opens its read-only transcript beside the terminal.
 */
export function AgentStrip({
  agents,
  selectedId,
  onSelect,
}: {
  agents: Agent[];
  selectedId: string | null;
  onSelect: (agentId: string | null) => void;
}) {
  const now = useNow();
  const subagents = orderAgents(agents.filter((a) => a.kind === "subagent"));
  return (
    <div
      role="tablist"
      aria-label="Agents"
      className="flex h-(--agent-strip-height) shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2"
    >
      <Chip selected={selectedId === null} onClick={() => onSelect(null)}>
        <span className="size-1.5 rounded-full bg-primary" />
        main
      </Chip>
      {subagents.length > 0 && <span className="mx-1 h-3.5 w-px shrink-0 bg-border-strong" />}
      {subagents.map((a) => (
        <Chip
          key={a.id}
          selected={selectedId === a.id}
          dim={a.status === "done"}
          onClick={() => onSelect(selectedId === a.id ? null : a.id)}
        >
          <AgentStatusIcon status={a.status} />
          <span className="max-w-32 truncate">{a.label}</span>
          {a.status === "running" && (
            <span className="font-mono text-2xs text-subtle-foreground tabular-nums">{formatElapsed(a.startedAt, now)}</span>
          )}
        </Chip>
      ))}
    </div>
  );
}

function Chip({
  selected,
  dim,
  onClick,
  children,
}: {
  selected: boolean;
  dim?: boolean;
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
        "flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
        selected
          ? "border-primary/50 bg-primary-soft text-foreground"
          : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
        dim && !selected && "text-subtle-foreground",
      )}
    >
      {children}
    </button>
  );
}
