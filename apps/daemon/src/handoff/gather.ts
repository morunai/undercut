/**
 * What the next agent has to know of a conversation: what the user wanted, what was said, what ran and how it ended.
 * Pure, over the normalized messages of the main conversation (transcripts/), which are the same for every agent. The
 * texts are as they were: build.ts cleans and cuts them.
 */
import type { TranscriptMessage } from "@ccx/protocol";

const MARKER = /^\[Undercut handoff from [^\]\n]{1,40}\]/;

/** A text of build.ts: a user message that no user wrote. Never a title, a goal or a thing to quote. */
export const isHandoff = (text: string): boolean => MARKER.test(text);

/** Headings of build.ts that are read again here: everything else in a handoff is quoted behind `> `. */
export const NOTE_HEADING = "## The user's note";
export const GOAL_HEADING = "## What the user first asked for";

export interface Said {
  /** `other`: another thread, or Undercut, wrote to the agent. */
  who: "user" | "agent" | "other";
  text: string;
  /** Counts the user's messages: what belongs to one turn. */
  turn: number;
  /** Part of the text was already missing. */
  truncated?: boolean;
  /** Said before the summary: the user's last request, when the conversation was compacted on the way. */
  beforeSummary?: true;
}

export interface Command {
  command: string;
  outcome: "ok" | "failed" | "declined" | "open";
  exitCode?: number;
  /** Of one that failed. */
  output?: string;
}

/**
 * How it ended. `finished`: the agent said something and stopped. `working`: in the middle of a turn. `asked`, `plan`:
 * a question or a plan the user has not answered.
 */
export type Ending = "finished" | "working" | "interrupted" | "limit" | "error" | "asked" | "plan" | "nothing";

export interface Gathered {
  goal?: string;
  /** What the agent itself kept of the conversation when it was compacted; `said` begins after it. */
  summary?: string;
  /** Oldest first. */
  said: Said[];
  /** Index in `said`: the last thing the user wanted. */
  lastRequest?: number;
  ending: Ending;
  /** `limit`, `error`: its words. */
  error?: string;
  /** Oldest first, each command once, as it went the last time; none that only reads. */
  commands: Command[];
  /** Files the agent wrote, the last one last. */
  files: string[];
  /** The agent's own list of steps, when it had one. */
  tasks: { text: string; status: string }[];
  /** Started in the background and not known to have ended. */
  background: string[];
}

type Input = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): Input[] => (Array.isArray(v) ? v.filter((x) => typeof x === "object" && x !== null) : []);

const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;
const OTHER = /^(?:Message from (?:Claude|Codex) in the thread |Report from Undercut, not from the user)/;
/** Says only that the work should go on. */
const GO_ON =
  /^(?:(?:please|ok|okay|yes)[, ]+)?(?:continue|go on|keep going|carry on|resume|try again|retry|weiter|mach weiter|tiếp|tiếp đi|(?:làm )?tiếp tục(?: đi| nhé)?|làm tiếp(?: đi| nhé)?|thử lại)(?: please)?[\s.!…]*$/iu;
/** Commands of the program itself, not requests to the agent. */
export const PROGRAM =
  /^\/(?:add-dir|agents|clear|compact|config|context|copy|cost|doctor|effort|exit|export|fast|help|hooks|ide|login|logout|mcp|memory|model|new|permissions|plugin|quit|rename|resume|rewind|status|statusline|tasks|theme|usage|vim)\b/;
const REJECTED = /^(?:The user doesn't want to |Declined\.$)/;

const READS =
  /^(?:\w+=\S*\s+)*(?:cd|ls|cat|head|tail|sed -n|nl|wc|pwd|echo|rg|grep|find|fd|tree|stat|file|which|sort|uniq|cut|jq|true|git (?:-C \S+ )?(?:status|diff|log|show|branch|rev-parse|blame|ls-files))(?:\s|$)/;
/** Only looks at things: nothing to know about for the next agent, and Codex reads every file this way. */
function onlyReads(command: string): boolean {
  const bare = command.replace(/'[^']*'|"[^"]*"/g, "''");
  if (/[^2&]>\s*[^&\s/]|-delete\b|-exec\b/.test(bare)) return false;
  const parts = bare.split(/&&|\|\||[|;\n]/).map((part) => part.trim());
  return parts.every((part) => part === "" || READS.test(part));
}

/** The quoted lines under a heading of an earlier handoff. */
function section(handoff: string, heading: string): string | undefined {
  const lines = handoff.split("\n");
  const from = lines.indexOf(heading);
  if (from < 0) return undefined;
  const end = lines.findIndex((l, i) => i > from && l.startsWith("## "));
  const quoted = lines.slice(from, end < 0 ? undefined : end).filter((l) => l.startsWith(">"));
  return quoted.map((l) => l.replace(/^> ?/, "")).join("\n") || undefined;
}

/** Without what Claude Code wraps it in for itself: which tools it had, where the whole transcript is, to go on at once. */
function ownSummary(text: string): string {
  return text
    .replace(/<(system-reminder|tools-used-before-summary)>[\s\S]*?<\/\1>\n?/g, "")
    .replace(/^This session is being continued from a previous conversation[^\n]*\n+/m, "")
    .replace(
      /^(?:If you need specific details from before compaction|Continue the conversation from where it left off)[^\n]*$/gm,
      "",
    )
    .replace(/^Recent messages are preserved verbatim\.$/gm, "")
    .trim();
}

function questions(input: Input): string {
  return list(input.questions)
    .map((q) => [str(q.question), ...list(q.options).map((o) => `- ${str(o.label)}`)].join("\n"))
    .join("\n\n");
}

/** `since`: only what came at or after this time (the agent that takes over knows the rest). */
export function gather(all: readonly TranscriptMessage[], since = 0): Gathered {
  const messages = all.filter((m) => m.ts >= since && !("agentId" in m && m.agentId));
  const said: Said[] = [];
  const commands = new Map<string, Command>();
  const files = new Set<string>();
  const tasks = new Map<string, { text: string; status: string }>();
  const background = new Map<string, string>();
  const calls = new Map<string, { name: string; input: Input }>();
  let goal: string | undefined;
  let summary: string | undefined;
  let ending: Ending = "nothing";
  let error: string | undefined;
  let turn = 0;
  let lastRequest: Said | undefined;

  const say = (who: Said["who"], text: string, truncated?: boolean): Said => {
    const one: Said = { who, text, turn, ...(truncated ? { truncated } : {}) };
    said.push(one);
    return one;
  };
  const request = (text: string, truncated?: boolean) => {
    const failed = ending === "limit" || ending === "error" || ending === "interrupted";
    const goesOn = GO_ON.test(text.trim().normalize());
    // Trying again after a limit says nothing new, however often.
    const again = failed && (goesOn || text === lastRequest?.text);
    ending = "working";
    if (again) return;
    turn++;
    const one = say("user", text, truncated);
    if (!goesOn || !lastRequest) lastRequest = one;
    if (!goesOn) goal ??= text;
  };

  for (const [i, m] of messages.entries()) {
    switch (m.kind) {
      case "user": {
        const text = m.text.trim();
        if (isHandoff(text)) {
          // Its note is the user's word, and what led to the work after it.
          const note = section(text, NOTE_HEADING);
          goal ??= section(text, GOAL_HEADING) ?? note;
          if (note) request(note);
          else ending = "working";
        } else if (INTERRUPTED.test(text)) {
          if (ending !== "nothing") ending = "interrupted";
        } else if (OTHER.test(text)) {
          turn++;
          say("other", text, m.truncated);
          ending = "working";
        } else {
          const pictures = m.imageCount ? `[${m.imageCount === 1 ? "a picture" : `${m.imageCount} pictures`}]` : "";
          request([text, pictures].filter((t) => t !== "").join("\n"), m.truncated);
        }
        break;
      }
      case "local_command": {
        const command = m.command?.trim();
        const next = messages[i + 1];
        const answered = m.output !== undefined || (next?.kind === "local_command" && next.command === undefined);
        // A command or skill of the user's own is a request like any other.
        if (command?.startsWith("/") && !answered && !PROGRAM.test(command))
          request(`${command}\n(a command or skill; its text is not kept here)`);
        break;
      }
      case "agent_message":
        say("other", m.text, m.truncated);
        break;
      case "assistant_text":
        if (m.text.trim() === "") break;
        say("agent", m.text, m.truncated);
        ending = "finished";
        break;
      case "thinking":
        ending = "working";
        break;
      case "tool_use": {
        const input = m.input as Input;
        calls.set(m.toolUseId, { name: m.name, input });
        ending = "working";
        if (m.name === "Bash" && str(input.command)) {
          const command = str(input.command);
          commands.delete(command);
          commands.set(command, { command, outcome: "open" });
        } else if (m.name === "AskUserQuestion") {
          say("agent", `Asked the user:\n${questions(input)}`);
          ending = "asked";
        } else if (m.name === "ExitPlanMode" && str(input.plan)) {
          say("agent", `Proposed this plan:\n${str(input.plan)}`, m.truncated);
          ending = "plan";
        } else if (m.name === "TodoWrite") {
          tasks.clear();
          for (const [n, t] of list(input.todos).entries())
            tasks.set(String(n), { text: str(t.content), status: str(t.status) });
        } else if (m.name === "TaskUpdate") {
          const task = tasks.get(str(input.taskId));
          if (task) {
            task.status = str(input.status) || task.status;
            task.text = str(input.subject) || task.text;
          }
        } else if (/^(?:KillShell|KillBash|TaskStop)$/.test(m.name)) {
          background.delete(str(input.task_id) || str(input.shell_id));
        }
        break;
      }
      case "tool_result": {
        const call = calls.get(m.toolUseId);
        if (!call) break;
        calls.delete(m.toolUseId);
        ending = "working";
        const { name, input } = call;
        const words = REJECTED.test(m.content) ? /the user said:\s*([\s\S]+)/.exec(m.content)?.[1] : undefined;
        const command = name === "Bash" ? commands.get(str(input.command)) : undefined;
        const running = m.backgroundTaskId ?? (m.resultStatus === "async_launched" ? m.launchedAgentId : undefined);
        if (command) {
          const code = /^Exit code (\d+)\n?/.exec(m.content);
          if (REJECTED.test(m.content)) command.outcome = "declined";
          else if (m.isError || code) {
            command.outcome = "failed";
            command.output = code ? m.content.slice(code[0].length) : m.content;
            if (code) command.exitCode = Number(code[1]);
          } else if (running) commands.delete(command.command);
          else command.outcome = "ok";
        } else if (name === "AskUserQuestion" && !m.isError) {
          const answer =
            /^(?:Your questions have been answered|User has answered your questions): ([\s\S]*?)(?:\. You can now continue.*)?$/;
          say("user", `Answered: ${answer.exec(m.content.trim())?.[1] ?? m.content}`);
        } else if (name === "ExitPlanMode") {
          if (!m.isError) say("user", "Approved the plan.");
          else if (!words) say("user", "Did not approve the plan.");
        } else if (name === "TaskCreate") {
          const id = /^Task #(\S+) created/.exec(m.content)?.[1];
          if (id) tasks.set(id, { text: str(input.subject), status: "pending" });
        }
        const file = str(input.file_path) || str(input.notebook_path);
        if (file && !m.isError && /^(?:Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) {
          files.delete(file);
          files.add(file);
        }
        if (running) background.set(running, str(input.command) || `an agent: ${str(input.description)}`);
        if (words) request(words.split("\n\nNote: The user's next")[0]?.trim() as string);
        break;
      }
      case "task_notification":
        background.delete(m.taskId);
        break;
      case "compact_boundary":
        if (!m.summary) break;
        summary = ownSummary(m.summary);
        // In the middle of a turn: what the user asked for last is what goes on.
        said.splice(0, said.length, ...(lastRequest ? [lastRequest] : []));
        if (lastRequest) lastRequest.beforeSummary = true;
        break;
      case "system":
        if (m.subtype !== "api_error") break;
        // One without words is a try that is followed by another.
        if (!m.text) break;
        error = m.text;
        ending = /limit/i.test(error) && !/context|\btokens?\b|API Error/i.test(error) ? "limit" : "error";
        break;
    }
  }

  // Nobody but another thread ever asked for anything.
  goal ??= said.find((s) => s.who === "other")?.text;
  const last = lastRequest ? said.indexOf(lastRequest) : -1;
  return {
    ...(goal ? { goal } : {}),
    ...(summary ? { summary } : {}),
    said,
    ...(last >= 0 ? { lastRequest: last } : {}),
    ending,
    ...(error && (ending === "limit" || ending === "error") ? { error } : {}),
    commands: [...commands.values()].filter((c) => c.outcome === "open" || !onlyReads(c.command)),
    files: [...files],
    tasks: [...tasks.values()].filter((t) => t.text && t.status !== "deleted"),
    background: [...background.values()],
  };
}
