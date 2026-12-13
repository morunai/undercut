import type { PermissionRequest, Statusline, Thread } from "@ccx/protocol";
import { AlertTriangle, CornerDownRight, Eye, Folder, GitBranch, GitFork } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { shortPath, threadCwd } from "@/lib/lanes";
import { meters } from "@/lib/statusline";
import { forkOrigin } from "@/lib/tree";
import { cn, formatElapsed, formatUsd } from "@/lib/utils";
import { METER_THRESHOLD, TIMING } from "@/styles/status";
import { StatusDot, sentenceClass, statusSentence, THREAD_STATUS_LABEL } from "./status";

/** Compact meter (patterns §6): label, bar, percentage. Neutral below warn, then amber, then red. */
function Meter({ label, pct, hint }: { label: string; pct: number; hint: string }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const level = clamped >= METER_THRESHOLD.critical ? "critical" : clamped >= METER_THRESHOLD.warn ? "warn" : "ok";
  return (
    <span className="flex items-center gap-1.5" title={hint}>
      {level === "critical" && <AlertTriangle className="size-3 text-meter-critical" aria-hidden />}
      <span className="text-text-tertiary">{label}</span>
      <span
        className="relative hidden h-(--ccx-layout-statusline-meter-thickness) w-(--ccx-layout-statusline-meter-width) overflow-hidden rounded-full bg-meter-track @2xl:block"
        role="meter"
        aria-label={hint}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span
          className={cn(
            "absolute inset-y-0 left-0 rounded-full",
            level === "critical" ? "bg-meter-critical" : level === "warn" ? "bg-meter-warn" : "bg-meter-fill",
          )}
          style={{ width: `${clamped}%` }}
        />
      </span>
      <span className="w-7 text-text-primary tabular-nums">{Math.round(clamped)}%</span>
    </span>
  );
}

/**
 * Statusline header (SPEC §5, patterns §6): left = fork breadcrumb or status sentence, then the branch (or, for a
 * workspace thread with no branch, the folder claude runs in); right = model · ctx · 5h · 7d · $ plus the permission
 * mode (shown, never forced: Q9) and Fork. A meter whose field is missing or not a finite number is hidden, never
 * shown as 0% / NaN: API-key, GLM and Bedrock backends send no usage limits and often no cost or context.
 * Stale after `timing.statusline-stale` without a tick while working.
 */
export function StatusHeader({
  thread,
  threads,
  statusline,
  permission,
  runningSubagents,
  live,
  onOpenParent,
  onFork,
}: {
  thread: Thread;
  threads: Thread[];
  statusline: Statusline | undefined;
  permission: PermissionRequest | undefined;
  runningSubagents: number;
  live: boolean;
  onOpenParent: (id: string) => void;
  /** Absent: no Fork button (unmanaged threads). */
  onFork?: (() => void) | undefined;
}) {
  const now = useNow(10_000);
  const origin = forkOrigin(thread, threads);
  const sentence = statusSentence(thread, permission, runningSubagents);
  const s = statusline;
  const m = meters(s);
  const stale = !live || (s !== undefined && thread.status === "working" && now - s.updatedAt > TIMING.statuslineStale);
  const cwd = threadCwd(thread);
  const mode = thread.permissionMode && thread.permissionMode !== "default" ? thread.permissionMode : undefined;

  return (
    // Container queries: in a split pane the meters collapse to plain percentages first.
    <div className="@container flex h-(--ccx-layout-statusline-height) shrink-0 items-center gap-3 overflow-hidden border-b border-border-subtle bg-surface-base px-3 font-mono text-2xs whitespace-nowrap">
      <span className="flex min-w-0 items-center gap-1.5 font-sans text-sm">
        <StatusDot status={thread.status} live={live} />
        {origin ? (
          <span className="flex min-w-0 items-center gap-1 text-text-tertiary">
            <CornerDownRight className="size-3 shrink-0" />
            <span className="shrink-0">branched from</span>
            {thread.parentThreadId && threads.some((t) => t.id === thread.parentThreadId) ? (
              <button
                type="button"
                className="max-w-(--ccx-layout-breadcrumb-ancestor-max) truncate text-text-link hover:underline"
                onClick={() => onOpenParent(thread.parentThreadId as string)}
              >
                {threads.find((t) => t.id === thread.parentThreadId)?.title}
              </button>
            ) : (
              <span>deleted thread</span>
            )}
            {thread.forkPointMessageIndex !== undefined && (
              <span className="shrink-0 font-mono text-2xs">· msg #{thread.forkPointMessageIndex}</span>
            )}
          </span>
        ) : (
          <>
            <span className="shrink-0 text-text-secondary">{THREAD_STATUS_LABEL[thread.status]}</span>
            {sentence && sentence.text !== THREAD_STATUS_LABEL[thread.status] && (
              <span className={cn("truncate", sentenceClass(sentence.status))}>
                · {sentence.text.replace(/^[^·]*· /, "")}
              </span>
            )}
          </>
        )}
      </span>
      {thread.branch ? (
        <span
          className="hidden min-w-0 items-center gap-1 truncate text-text-tertiary @4xl:flex"
          title={thread.worktreePath ?? cwd}
          data-testid="thread-branch"
        >
          <GitBranch className="size-3 shrink-0" />
          <span className="truncate">{thread.branch}</span>
        </span>
      ) : (
        cwd && (
          // Workspace threads (ADR 0003) have no ccx branch: show where claude runs instead.
          <span
            className="hidden min-w-0 items-center gap-1 truncate text-text-tertiary @3xl:flex"
            title={cwd}
            data-testid="thread-cwd"
          >
            <Folder className="size-3 shrink-0" />
            <span className="truncate">{shortPath(cwd)}</span>
          </span>
        )
      )}
      {thread.unmanaged && (
        <span className="flex shrink-0 items-center gap-1 rounded-full border border-border-default px-1.5 py-px font-sans text-text-secondary">
          <Eye className="size-3" /> outside ccx · read-only
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2 @2xl:gap-3">
        {mode && (
          <span
            className="rounded-full border border-border-default px-1.5 py-px text-text-secondary"
            title="Permission mode (set in Claude Code)"
          >
            {mode}
          </span>
        )}
        {s && m.any ? (
          <span
            className={cn("flex shrink-0 items-center gap-2 @2xl:gap-3", stale && "opacity-(--ccx-opacity-stale)")}
            role="group"
            aria-label="Statusline"
            title={stale ? `as of ${formatElapsed(s.updatedAt, now)} ago` : undefined}
          >
            {m.model && (
              <span className="rounded-full border border-border-strong px-1.5 py-px ccx-text-mono-meter text-text-primary">
                {m.model}
              </span>
            )}
            {m.contextPct !== undefined && (
              <Meter
                label="ctx"
                pct={m.contextPct}
                hint={`Context ${Math.round(m.contextPct)}%${m.contextTokens !== undefined ? ` · ${m.contextTokens.toLocaleString()} tokens` : ""}`}
              />
            )}
            {m.limit5hPct !== undefined && <Meter label="5h" pct={m.limit5hPct} hint="5-hour usage limit" />}
            {m.limit7dPct !== undefined && <Meter label="7d" pct={m.limit7dPct} hint="7-day usage limit" />}
            {m.costUsd !== undefined && (
              <>
                <span className="h-3 w-px bg-border-default" />
                <span className="text-text-primary tabular-nums" title="Session cost">
                  {formatUsd(m.costUsd)}
                </span>
              </>
            )}
          </span>
        ) : null}
        {onFork && (
          <Hint label="Fork: a new thread that starts from this conversation, in its own tab">
            <Button size="icon-sm" aria-label="Fork thread" onClick={onFork} className="-mr-1">
              <GitFork />
            </Button>
          </Hint>
        )}
      </span>
    </div>
  );
}
