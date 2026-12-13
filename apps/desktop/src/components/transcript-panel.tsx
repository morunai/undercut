import type { Agent, TranscriptMessage, TranscriptMessageOf } from "@ccx/protocol";
import { ChevronRight, Loader2, Lock, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/use-now";
import { cn, formatElapsed } from "@/lib/utils";
import { AGENT_STATUS, type StatusKey } from "@/styles/status";
import { AGENT_STATUS_LABEL, AgentStatusIcon } from "./status";

type ToolResult = TranscriptMessageOf<"tool_result">;

const PILL: Record<StatusKey, string> = {
  working: "border-status-working-border bg-status-working-tint text-status-working-fg",
  "needs-input": "border-status-needs-input-border bg-status-needs-input-tint text-status-needs-input-fg",
  idle: "border-status-idle-border bg-status-idle-tint text-status-idle-fg",
  done: "border-status-done-border bg-status-done-tint text-status-done-fg",
  failed: "border-status-failed-border bg-status-failed-tint text-status-failed-fg",
  interrupted: "border-status-interrupted-border bg-status-interrupted-tint text-status-interrupted-fg",
};

/**
 * Read-only subagent transcript (SPEC §5, patterns §8), rendered beside the terminal — never instead of it.
 * Rendered from normalized jsonl messages (`TranscriptMessage`, SPEC §4.3). Text is untrusted: rendered as
 * plain text only (ADR 0002 D18).
 */
export function TranscriptPanel({
  agent,
  messages,
  error,
  live,
  onRetry,
  onClose,
}: {
  agent: Agent;
  messages: TranscriptMessage[] | undefined;
  /** Set when the transcript could not be loaded. */
  error?: string | undefined;
  live: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const now = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const results = new Map<string, ToolResult>();
  for (const m of messages ?? []) if (m.kind === "tool_result") results.set(m.toolUseId, m);
  const running = agent.status === "running" || agent.status === "starting";

  // Follow new messages unless the user scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages?.length]);

  return (
    <section
      aria-label={`Subagent transcript: ${agent.label}`}
      className="flex w-(--ccx-layout-transcript-panel-width) max-w-[48%] min-w-(--ccx-layout-transcript-panel-min-width) shrink-0 flex-col border-l border-border-subtle bg-surface-panel"
    >
      <header className="flex shrink-0 items-start gap-2 border-b border-border-subtle py-2 pr-1.5 pl-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate ccx-text-heading" title={agent.label}>
              {agent.label}
            </span>
            <span
              className={cn(
                "shrink-0 rounded-full border px-1.5 py-px ccx-text-eyebrow uppercase",
                PILL[AGENT_STATUS[agent.status]],
              )}
            >
              {AGENT_STATUS_LABEL[agent.status]}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1 text-xs text-text-tertiary">
            {agent.agentType && <span>{agent.agentType} ·</span>}
            <span>
              started {formatElapsed(agent.startedAt, now)} ago · ran{" "}
              {formatElapsed(agent.startedAt, agent.endedAt ?? (live ? now : agent.startedAt))}
            </span>
            <span className="ml-1 flex items-center gap-1 rounded-full border border-border-default px-1.5">
              <Lock className="size-2.5" /> read-only
            </span>
          </div>
        </div>
        <Button size="icon-sm" aria-label="Close transcript" onClick={onClose}>
          <X />
        </Button>
      </header>
      {!live && (
        <div className="border-b border-border-subtle px-3 py-1 text-xs text-text-tertiary">
          Disconnected: not updating
        </div>
      )}
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 select-text"
      >
        {!agent.agentId && (
          <p className="flex items-center gap-2 text-sm text-text-tertiary">
            <Loader2 className="size-3.5 animate-spin" /> Waiting for transcript…
          </p>
        )}
        {agent.agentId && messages === undefined && !error && (
          <p className="text-sm text-text-tertiary">Loading transcript…</p>
        )}
        {messages === undefined && error && (
          <div role="alert" className="space-y-2 text-sm">
            <p className="text-status-failed-fg">Couldn't load this transcript.</p>
            <p className="font-mono text-2xs break-all text-text-tertiary">{error}</p>
            <Button size="sm" variant="secondary" onClick={onRetry}>
              Retry
            </Button>
          </div>
        )}
        {messages?.length === 0 && <p className="text-sm text-text-tertiary">No messages yet.</p>}
        {messages?.map((m) =>
          m.kind === "tool_result" ? null : (
            <Message key={m.uuid} message={m} result={m.kind === "tool_use" ? results.get(m.toolUseId) : undefined} />
          ),
        )}
        {running && agent.agentId && (
          <div className="flex items-center gap-2 text-xs text-text-tertiary">
            <AgentStatusIcon status={agent.status} live={live} /> Working…
          </div>
        )}
        {agent.status === "interrupted" && (
          <div className="rounded-sm border border-status-interrupted-border bg-status-interrupted-tint px-2.5 py-1.5 text-sm text-status-interrupted-fg">
            Interrupted by restart: transcript ends here
          </div>
        )}
      </div>
    </section>
  );
}

function Message({ message: m, result }: { message: TranscriptMessage; result: ToolResult | undefined }) {
  switch (m.kind) {
    case "user":
      return (
        <div className="rounded-sm bg-fill-selected px-2.5 py-2">
          <div className="mb-0.5 ccx-text-eyebrow text-text-tertiary uppercase">Prompt from main</div>
          <p className="text-md leading-relaxed whitespace-pre-wrap">{m.text}</p>
        </div>
      );
    case "assistant_text":
    case "agent_message":
      return <p className="text-md leading-relaxed whitespace-pre-wrap text-text-primary">{m.text}</p>;
    case "thinking":
      return <Thinking text={m.text} durationMs={m.durationMs} />;
    case "tool_use":
      return <ToolCall name={m.name} input={m.input} result={result} />;
    case "compact_boundary":
      return <Divider>Context compacted</Divider>;
    case "system":
    case "local_command":
    case "task_notification":
      return (
        <p className="font-mono text-2xs text-text-tertiary">
          {m.kind === "system"
            ? (m.text ?? m.subtype)
            : m.kind === "local_command"
              ? m.command
              : `${m.taskId} ${m.status}`}
        </p>
      );
    case "tool_result":
      return null;
  }
}

function Divider({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-2xs text-text-tertiary">
      <span className="h-px flex-1 bg-border-subtle" />
      {children}
      <span className="h-px flex-1 bg-border-subtle" />
    </div>
  );
}

function Thinking({ text, durationMs }: { text: string; durationMs: number | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setOpen(!open)}
      className="block w-full text-left text-sm text-text-tertiary hover:text-text-secondary"
    >
      <ChevronRight className={cn("mr-1 inline size-3 transition-transform duration-collapse", open && "rotate-90")} />
      {durationMs ? `Thought for ${Math.max(1, Math.round(durationMs / 1000))}s` : "Thinking"}
      {open && <p className="mt-1 leading-relaxed whitespace-pre-wrap text-text-secondary">{text}</p>}
    </button>
  );
}

/** One-line summary of a tool input: the most telling argument. */
function summarize(input: Record<string, unknown>): string {
  for (const key of ["command", "file_path", "pattern", "path", "url", "description", "prompt"]) {
    const v = input[key];
    if (typeof v === "string") return v;
  }
  return JSON.stringify(input);
}

function ToolCall({
  name,
  input,
  result,
}: {
  name: string;
  input: Record<string, unknown>;
  result: ToolResult | undefined;
}) {
  const [open, setOpen] = useState(result?.isError ?? false);
  const bash = name === "Bash";
  return (
    <div
      className={cn(
        "rounded-sm border font-mono text-sm",
        bash ? "bg-surface-sunken" : "",
        result?.isError ? "border-status-failed-border" : "border-border-default",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-fill-hover"
        aria-expanded={open}
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-text-tertiary transition-transform duration-collapse",
            open && "rotate-90",
          )}
        />
        {bash ? (
          <span className="text-terminal-ansi-green">$</span>
        ) : (
          <span className="font-medium text-text-primary">{name}</span>
        )}
        <span className="truncate text-text-secondary">{summarize(input)}</span>
        {!result && (
          <Loader2 className="ml-auto size-3 shrink-0 animate-spin text-status-working-dot" aria-label="Running" />
        )}
        {result?.isError && <span className="ml-auto shrink-0 text-2xs text-status-failed-fg">error</span>}
      </button>
      {open && result && (
        <pre className="max-h-56 overflow-auto border-t border-border-subtle px-2 py-1.5 leading-relaxed whitespace-pre-wrap text-text-secondary">
          {result.content}
        </pre>
      )}
    </div>
  );
}
