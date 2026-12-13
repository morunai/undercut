import { ChevronRight, Lock, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/use-now";
import { cn, formatElapsed } from "@/lib/utils";
import type { Agent, NormalizedMessage } from "@/protocol/types";
import { AGENT_STATUS_LABEL, AgentStatusIcon } from "./status";

/**
 * Read-only subagent transcript (SPEC §5), rendered beside the terminal — never instead of it.
 * Rendered from normalized jsonl messages (SPEC §4.3).
 */
export function TranscriptPanel({
  agent,
  messages,
  error,
  onRetry,
  onClose,
}: {
  agent: Agent;
  messages: NormalizedMessage[] | undefined;
  /** Set when the transcript could not be loaded. */
  error?: string | undefined;
  onRetry: () => void;
  onClose: () => void;
}) {
  const now = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const results = new Map<string, Extract<NormalizedMessage, { type: "tool_result" }>>();
  for (const m of messages ?? []) if (m.type === "tool_result") results.set(m.toolUseId, m);

  // Follow new messages unless the user scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages?.length]);

  return (
    <section
      aria-label={`Subagent transcript: ${agent.label}`}
      className="flex w-(--transcript-width) max-w-[48%] min-w-64 shrink-0 flex-col border-l border-border bg-surface"
    >
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-3">
        <AgentStatusIcon status={agent.status} />
        <span className="truncate text-sm font-medium">{agent.label}</span>
        <span className="text-2xs text-subtle-foreground">
          {AGENT_STATUS_LABEL[agent.status]} · {formatElapsed(agent.startedAt, agent.endedAt ? Date.parse(agent.endedAt) : now)}
        </span>
        <span className="ml-auto flex items-center gap-1 rounded border border-border px-1.5 py-px text-2xs text-subtle-foreground">
          <Lock className="size-2.5" /> read-only
        </span>
        <Button size="icon-sm" aria-label="Close transcript" onClick={onClose}>
          <X />
        </Button>
      </header>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 select-text"
      >
        {messages === undefined && !error && <p className="text-xs text-subtle-foreground">Loading transcript…</p>}
        {messages === undefined && error && (
          <div role="alert" className="space-y-2 text-xs">
            <p className="text-muted-foreground">Couldn't load this transcript.</p>
            <p className="font-mono text-2xs break-all text-subtle-foreground">{error}</p>
            <Button size="sm" variant="secondary" onClick={onRetry}>
              Retry
            </Button>
          </div>
        )}
        {messages?.length === 0 && <p className="text-xs text-subtle-foreground">No messages yet.</p>}
        {messages?.map((m) =>
          m.type === "tool_result" ? null : <Message key={m.uuid} message={m} result={m.type === "tool_use" ? results.get(m.toolUseId) : undefined} />,
        )}
        {agent.status === "running" && (
          <div className="flex items-center gap-2 text-2xs text-subtle-foreground">
            <span className="size-1.5 animate-pulse-dot rounded-full bg-status-working" /> working…
          </div>
        )}
      </div>
    </section>
  );
}

function Message({
  message: m,
  result,
}: {
  message: NormalizedMessage;
  result: Extract<NormalizedMessage, { type: "tool_result" }> | undefined;
}) {
  switch (m.type) {
    case "user":
      return (
        <div className="rounded-md border border-border bg-surface-raised px-2.5 py-2">
          <div className="mb-0.5 text-2xs font-medium tracking-wide text-subtle-foreground uppercase">Prompt</div>
          <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.text}</p>
        </div>
      );
    case "assistant":
      return (
        <div className="flex gap-2">
          <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
          <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.text}</p>
        </div>
      );
    case "thinking":
      return <Thinking text={m.text} />;
    case "tool_use":
      return <ToolCall name={m.name} input={m.input} result={result} />;
    case "tool_result":
      return null;
  }
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setOpen(!open)}
      className="block w-full text-left text-xs text-subtle-foreground italic hover:text-muted-foreground"
    >
      <span className="not-italic">✻</span> Thinking{open ? "" : "…"}
      {open && <p className="mt-1 leading-relaxed whitespace-pre-wrap">{text}</p>}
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
  result: Extract<NormalizedMessage, { type: "tool_result" }> | undefined;
}) {
  const [open, setOpen] = useState(result?.isError ?? false);
  return (
    <div className={cn("rounded-md border font-mono text-xs", result?.isError ? "border-status-failed/40" : "border-border")}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-accent/50"
        aria-expanded={open}
      >
        <ChevronRight className={cn("size-3 shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")} />
        <span className="text-primary">{name}</span>
        <span className="truncate text-muted-foreground">{summarize(input)}</span>
        {!result && <span className="ml-auto size-1.5 shrink-0 animate-pulse-dot rounded-full bg-status-working" />}
        {result?.isError && <span className="ml-auto shrink-0 text-2xs text-status-failed">error</span>}
      </button>
      {open && result && (
        <pre className="max-h-56 overflow-auto border-t border-border px-2 py-1.5 leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {result.content}
        </pre>
      )}
    </div>
  );
}
