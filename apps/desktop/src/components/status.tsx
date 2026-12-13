import type { AgentStatus, PermissionRequest, Thread, ThreadStatus } from "@ccx/protocol";
import { Check, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { AGENT_STATUS, type StatusKey, THREAD_STATUS } from "@/styles/status";

export const THREAD_STATUS_LABEL: Record<ThreadStatus, string> = {
  working: "Working",
  needs_input: "Needs input",
  idle: "Idle",
  exited: "Exited",
  dormant: "Resumes when opened",
  done: "Done",
  failed: "Failed",
};

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = {
  starting: "Starting",
  running: "Running",
  done: "Finished",
  failed: "Failed",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

/**
 * One status glyph for every surface (patterns §1.1): shape + colour + label, so it never relies on colour
 * alone. Colours come from `color.status.<key>.*` via the generated status map.
 */
export function StatusGlyph({
  status,
  label,
  dashed,
  live = true,
  size = "md",
  className,
}: {
  status: StatusKey;
  label: string;
  /** Dormant threads: the idle ring, dashed. */
  dashed?: boolean;
  /** false = daemon down / stale: indicators stop animating. */
  live?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  const box = cn("inline-flex shrink-0 items-center justify-center", size === "sm" ? "size-2.5" : "size-3", className);
  const dot = size === "sm" ? "size-1.5" : "size-2";
  const icon = size === "sm" ? "size-2.5" : "size-3";
  let mark: React.ReactNode;
  switch (status) {
    case "working":
      mark = <span className={cn(dot, "rounded-full bg-status-working-dot", live && "animate-breathe")} />;
      break;
    case "needs-input":
      mark = <span className={cn(dot, "rounded-full bg-status-needs-input-dot", live && "animate-halo")} />;
      break;
    case "idle":
      mark = (
        <span className={cn(dot, "rounded-full border-[1.5px] border-status-idle-dot", dashed && "border-dashed")} />
      );
      break;
    case "done":
      mark = <Check className={cn(icon, "text-status-done-dot")} strokeWidth={3} />;
      break;
    case "failed":
      mark = <X className={cn(icon, "text-status-failed-dot")} strokeWidth={3} />;
      break;
    case "interrupted":
      mark = <span className={cn(dot, "rounded-[2px] border-[1.5px] border-status-interrupted-dot")} />;
      break;
  }
  return (
    <span role="img" aria-label={label} title={label} className={box} data-status={status}>
      {mark}
    </span>
  );
}

export function StatusDot({ status, live, className }: { status: ThreadStatus; live?: boolean; className?: string }) {
  return (
    <StatusGlyph
      status={THREAD_STATUS[status]}
      label={THREAD_STATUS_LABEL[status]}
      dashed={status === "dormant"}
      {...(live !== undefined ? { live } : {})}
      {...(className ? { className } : {})}
    />
  );
}

export function AgentStatusIcon({
  status,
  live,
  className,
}: {
  status: AgentStatus;
  live?: boolean;
  className?: string;
}) {
  return (
    <StatusGlyph
      status={AGENT_STATUS[status]}
      label={AGENT_STATUS_LABEL[status]}
      size="sm"
      {...(live !== undefined ? { live } : {})}
      {...(className ? { className } : {})}
    />
  );
}

/**
 * The status sentence that replaces a row's subtitle while something needs attention (patterns §1.2),
 * else the status note. `undefined` = nothing to say.
 */
export function statusSentence(
  thread: Thread,
  permission: PermissionRequest | undefined,
  runningSubagents: number,
): { text: string; status?: StatusKey } | undefined {
  if (thread.awaitingTrust) return { text: "Needs input · trust this folder", status: "needs-input" };
  switch (thread.status) {
    case "needs_input":
      return {
        text: permission ? `Needs input · permission for ${permission.toolName}` : "Needs input · question",
        status: "needs-input",
      };
    case "failed":
      return { text: "Failed · could not start", status: "failed" };
    case "exited":
      return { text: `Exited · code ${thread.exitCode ?? "?"}`, status: "interrupted" };
    case "dormant":
      return { text: "Resumes when opened" };
    case "working":
      if (runningSubagents > 0) {
        return {
          text: `Working · ${runningSubagents} subagent${runningSubagents === 1 ? "" : "s"}`,
          status: "working",
        };
      }
  }
  return thread.statusNote ? { text: thread.statusNote } : undefined;
}

/** Text class for a status sentence: status fg, else tertiary (patterns §1.2). */
export function sentenceClass(status: StatusKey | undefined): string {
  switch (status) {
    case "needs-input":
      return "text-status-needs-input-fg";
    case "failed":
      return "text-status-failed-fg";
    case "working":
      return "text-status-working-fg";
    case "interrupted":
      return "text-status-interrupted-fg";
    default:
      return "text-text-tertiary";
  }
}
