import { GitBranch } from "lucide-react";
import { cn, formatUsd } from "@/lib/utils";
import type { Statusline, Thread } from "@/protocol/types";
import { StatusDot, THREAD_STATUS_LABEL } from "./status";

/** Compact meter: label, thin bar, percentage. Turns amber/red as it fills. */
function Meter({ label, pct, hint }: { label: string; pct: number; hint: string }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const tone = clamped >= 90 ? "bg-status-failed" : clamped >= 75 ? "bg-status-needs-input" : "bg-muted-foreground";
  return (
    <span className="flex items-center gap-1.5" title={hint}>
      <span className="text-subtle-foreground">{label}</span>
      <span
        className="relative hidden h-1 w-(--meter-width) overflow-hidden rounded-full bg-border-strong @2xl:block"
        role="meter"
        aria-label={hint}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className={cn("absolute inset-y-0 left-0 rounded-full", tone)} style={{ width: `${clamped}%` }} />
      </span>
      <span className="w-7 text-foreground tabular-nums">{Math.round(clamped)}%</span>
    </span>
  );
}

/** Statusline header (SPEC §5): model · ctx% · 5h% · 7d% · $ */
export function StatusHeader({ thread, statusline }: { thread: Thread; statusline: Statusline | undefined }) {
  return (
    // Container queries: in a split pane the meters collapse to plain percentages first.
    <div className="@container flex h-(--header-height) shrink-0 items-center gap-3 overflow-hidden border-b border-border px-3 font-mono text-2xs whitespace-nowrap">
      <span className="flex min-w-0 items-center gap-1.5 font-sans text-xs">
        <StatusDot status={thread.status} />
        <span className="shrink-0 text-muted-foreground">{THREAD_STATUS_LABEL[thread.status]}</span>
        {thread.statusNote && <span className="truncate text-subtle-foreground">· {thread.statusNote}</span>}
      </span>
      <span className="hidden min-w-0 items-center gap-1 truncate text-subtle-foreground @4xl:flex" title={thread.worktreePath}>
        <GitBranch className="size-3 shrink-0" />
        <span className="truncate">{thread.branch}</span>
      </span>
      {statusline ? (
        <span className="ml-auto flex shrink-0 items-center gap-2 @2xl:gap-3" aria-label="Statusline">
          <span className="text-foreground">{statusline.model}</span>
          <Sep />
          <Meter label="ctx" pct={statusline.contextPct} hint={`Context ${Math.round(statusline.contextPct)}% · ${statusline.contextTokens.toLocaleString()} tokens`} />
          <Sep />
          <Meter label="5h" pct={statusline.limit5hPct} hint="5-hour usage limit" />
          <Sep />
          <Meter label="7d" pct={statusline.limit7dPct} hint="7-day usage limit" />
          <Sep />
          <span className="text-foreground tabular-nums" title="Session cost">
            {formatUsd(statusline.costUsd)}
          </span>
        </span>
      ) : (
        <span className="ml-auto text-subtle-foreground">no statusline yet</span>
      )}
    </div>
  );
}

const Sep = () => <span className="text-border-strong">·</span>;
