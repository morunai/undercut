import { Check, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AgentStatus, ThreadStatus } from "@/protocol/types";

export const THREAD_STATUS_LABEL: Record<ThreadStatus, string> = {
  working: "Working",
  needs_input: "Needs input",
  idle: "Idle",
  done: "Done",
  failed: "Failed",
};

/** Thread status dot. Shape + color, so it reads without relying on color alone. */
export function StatusDot({ status, className }: { status: ThreadStatus; className?: string }) {
  const label = THREAD_STATUS_LABEL[status];
  const base = "inline-flex size-3 shrink-0 items-center justify-center";
  switch (status) {
    case "working":
      return (
        <span role="img" aria-label={label} title={label} className={cn(base, className)}>
          <span className="size-2 animate-pulse-dot rounded-full bg-status-working" />
        </span>
      );
    case "needs_input":
      return (
        <span role="img" aria-label={label} title={label} className={cn(base, className)}>
          <span className="size-2 rounded-full bg-status-needs-input shadow-[0_0_0_3px_var(--warning-soft)]" />
        </span>
      );
    case "idle":
      return (
        <span role="img" aria-label={label} title={label} className={cn(base, className)}>
          <span className="size-2 rounded-full border border-status-idle" />
        </span>
      );
    case "done":
      return (
        <span role="img" aria-label={label} title={label} className={cn(base, "text-status-done", className)}>
          <Check className="size-3" strokeWidth={3} />
        </span>
      );
    case "failed":
      return (
        <span role="img" aria-label={label} title={label} className={cn(base, "text-status-failed", className)}>
          <X className="size-3" strokeWidth={3} />
        </span>
      );
  }
}

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = {
  running: "Running",
  done: "Finished",
  failed: "Failed",
  interrupted: "Interrupted",
};

export function AgentStatusIcon({ status, className }: { status: AgentStatus; className?: string }) {
  const label = AGENT_STATUS_LABEL[status];
  const base = "inline-flex size-3 shrink-0 items-center justify-center";
  switch (status) {
    case "running":
      return (
        <span role="img" aria-label={label} className={cn(base, className)}>
          <span className="size-1.5 animate-pulse-dot rounded-full bg-status-working" />
        </span>
      );
    case "done":
      return (
        <span role="img" aria-label={label} className={cn(base, "text-status-done", className)}>
          <Check className="size-3" strokeWidth={3} />
        </span>
      );
    case "failed":
      return (
        <span role="img" aria-label={label} className={cn(base, "text-status-failed", className)}>
          <X className="size-3" strokeWidth={3} />
        </span>
      );
    case "interrupted":
      return (
        <span role="img" aria-label={label} className={cn(base, className)}>
          <span className="size-2 rounded-[2px] border border-status-interrupted" />
        </span>
      );
  }
}
