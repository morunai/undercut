import { RefreshCw, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ConnectionState, ConnectionStatus } from "@/daemon/client";
import { useNow } from "@/hooks/use-now";
import { cn, formatElapsed } from "@/lib/utils";

/** Quiet when healthy (patterns §0.7): grey while connecting, nothing loud when open. */
export function ConnectionDot({ status }: { status: ConnectionStatus }) {
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "open" && "bg-status-done-dot",
        status === "connecting" && "bg-status-idle-dot",
        status === "reconnecting" && "bg-status-needs-input-dot",
        status === "down" && "bg-status-failed-dot",
      )}
    />
  );
}

/**
 * Shown above the terminal whenever the daemon connection is not open (patterns §14): amber "Reconnecting…",
 * escalating to red "Daemon down" after `timing.reconnect-escalate`. The UI keeps the last known state (stale);
 * Claude sessions keep running in tmux regardless (SPEC §4.6). Never a modal, never a layout change.
 */
export function ConnectionBanner({ connection, onRetry }: { connection: ConnectionState; onRetry: () => void }) {
  const now = useNow(500);
  if (connection.status === "open") return null;
  const retryIn = connection.nextRetryAt ? Math.max(0, Math.ceil((connection.nextRetryAt - now) / 1000)) : undefined;
  const down = connection.status === "down";

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 border-b px-3 text-sm whitespace-nowrap",
        down
          ? "border-status-failed-border bg-status-failed-tint"
          : "border-status-needs-input-border bg-status-needs-input-tint",
      )}
    >
      {down ? (
        <Unplug className="size-3.5 text-status-failed-dot" />
      ) : (
        // Static dot: only a thread's needs_input pulses (patterns §0.7).
        <RefreshCw className="size-3.5 text-status-needs-input-dot" />
      )}
      <span className={cn("shrink-0 font-medium", down ? "text-status-failed-fg" : "text-status-needs-input-fg")}>
        {connection.status === "connecting" && "Connecting to daemon…"}
        {connection.status === "reconnecting" && "Reconnecting…"}
        {down && "Daemon down"}
      </span>
      <span className="min-w-0 truncate text-text-secondary">
        Claude sessions keep running in tmux
        {connection.since ? ` · showing state as of ${formatElapsed(connection.since, now)} ago` : ""}
        {connection.error && <span className="ml-1.5 font-mono text-text-tertiary">{connection.error}</span>}
      </span>
      <span className="ml-auto shrink-0 font-mono text-2xs text-text-secondary">
        {connection.attempt > 0 && `attempt ${connection.attempt}`}
        {retryIn !== undefined && (retryIn > 0 ? ` · retry in ${retryIn}s` : " · retrying…")}
      </span>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry now
      </Button>
    </div>
  );
}
