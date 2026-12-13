import { RefreshCw, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ConnectionState, ConnectionStatus } from "@/daemon/client";
import { useNow } from "@/hooks/use-now";
import { cn } from "@/lib/utils";

export function ConnectionDot({ status }: { status: ConnectionStatus }) {
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "open" && "bg-status-done",
        status === "connecting" && "animate-pulse-dot bg-subtle-foreground",
        status === "reconnecting" && "animate-pulse-dot bg-status-needs-input",
        status === "down" && "bg-status-failed",
      )}
    />
  );
}

/**
 * Shown above the tabs whenever the daemon connection is not open. The UI keeps showing the last
 * known state (dimmed) — Claude sessions keep running in tmux regardless (SPEC §4.6).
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
        "flex h-(--banner-height) shrink-0 items-center gap-2 border-b px-3 text-xs whitespace-nowrap",
        down
          ? "border-status-failed/30 bg-danger-soft text-foreground"
          : "border-status-needs-input/25 bg-warning-soft text-foreground",
      )}
    >
      {down ? (
        <Unplug className="size-3.5 text-status-failed" />
      ) : (
        <RefreshCw className="size-3.5 animate-spin text-status-needs-input [animation-duration:2s]" />
      )}
      <span className="shrink-0 font-medium">
        {connection.status === "connecting" && "Connecting to daemon…"}
        {connection.status === "reconnecting" && "Reconnecting to daemon…"}
        {down && "Daemon unreachable"}
      </span>
      <span className="min-w-0 truncate text-muted-foreground">
        {down && "Claude sessions keep running in tmux — showing last known state."}
        {connection.error && <span className="ml-1.5 font-mono text-subtle-foreground">{connection.error}</span>}
      </span>
      <span className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground">
        {connection.attempt > 0 && `attempt ${connection.attempt}`}
        {retryIn !== undefined && (retryIn > 0 ? ` · retry in ${retryIn}s` : " · retrying…")}
      </span>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry now
      </Button>
    </div>
  );
}
