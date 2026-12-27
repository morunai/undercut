/**
 * A streaming model for the real Claude Code: the newest prompt says what to answer.
 *   do:slow   twelve lines, one every 300 ms        do:hang   nothing for 4 s, then a line
 *   do:long   thirty of them                        do:fail   an error that Claude Code does not try again
 *   do:limit  a usage limit, not to be tried again
 *   do:sleep  the Bash tool, `sleep 4`              do:ask    a Bash command that needs permission
 *   do:danger an `rm` Claude Code calls dangerous, which does nothing
 *   do:odd    a command in zsh syntax its checks cannot read, which does nothing
 *   do:nap    the same, `sleep 9`                   do:write  the Write tool, `notes.md` in Claude's folder
 *   do:choose the AskUserQuestion tool, one question with one answer, one with several;
 *             the answer SQLite makes the reply a slow one
 *   do:plan   the ExitPlanMode tool, with a plan in the file Claude Code names in plan mode
 *   do:agent  the Agent tool in the background; its agent answers slowly
 *   do:shell  the Bash tool in the background: two seconds, then exit code 3
 *   do:rename the ccx MCP server's rename_thread tool, "Named by Claude"
 * The text of a handoff quotes such words and asks for none of it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface FakeModel {
  url: string;
  /** What Claude Code sent since the last reply, per request. */
  asked: string[];
  /** Names of the tools Claude Code offered, all requests together. */
  offered: Set<string>;
  stop(): void;
}

type Block = { type: string; text?: string; content?: string | Block[] };
type Body = {
  model: string;
  stream?: boolean;
  tools?: { name?: string }[];
  messages: { role: string; content: string | Block[] }[];
};

const textOf = (content: string | Block[] | undefined): string =>
  typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? textOf(b.content)).join("\n");

const COMMANDS: Record<string, string> = {
  sleep: "sleep 4",
  nap: "sleep 9",
  ask: "mkdir -p asked && rmdir asked",
  danger: "false && rm -rf /ccx-nothing-here",
  odd: `false && unset $${"{(k)parameters[(I)CCX_NOTHING*]}"}`,
};
const QUESTIONS = [
  {
    question: "Which database?",
    header: "Database",
    multiSelect: false,
    options: [
      { label: "Postgres", description: "A server of its own" },
      { label: "SQLite", description: "One file" },
    ],
  },
  {
    question: "Which checks should run?",
    header: "Checks",
    multiSelect: true,
    options: [
      { label: "Lint", description: "Fast" },
      { label: "Tests", description: "Slow" },
      { label: "Types", description: "In between" },
    ],
  },
];
const TOOLS: Record<string, { name: string; input: object }> = {
  agent: {
    name: "Agent",
    input: {
      description: "Look around",
      prompt: "do:slow as the agent",
      subagent_type: "general-purpose",
      run_in_background: true,
    },
  },
  shell: {
    name: "Bash",
    input: { command: "sleep 2; exit 3", description: "Wait and fail", run_in_background: true },
  },
  rename: { name: "mcp__ccx__rename_thread", input: { title: "Named by Claude" } },
};
const LINES: Record<string, number> = { slow: 12, long: 30 };

export function startFakeModel(): FakeModel {
  const asked: string[] = [];
  const offered = new Set<string>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 1 });
      if (!pathname.endsWith("/messages")) return Response.json({});
      const body = (await req.json()) as Body;
      const message = { type: "message", role: "assistant", model: body.model };
      const usage = { input_tokens: 1, output_tokens: 1 };
      // Side requests (titles, summaries) have no tools.
      if (!body.stream || (body.tools?.length ?? 0) < 4) {
        const content = [{ type: "text", text: "ok" }];
        return Response.json({ ...message, id: "msg_side", content, stop_reason: "end_turn", usage });
      }
      for (const t of body.tools ?? []) if (t.name) offered.add(t.name);
      const since = body.messages.findLastIndex((m) => m.role === "assistant") + 1;
      const last = body.messages
        .slice(since)
        .map((m) => textOf(m.content))
        .join("\n");
      const n = asked.push(last);
      const wanted = last.includes("[Undercut handoff ") ? "" : last;
      const what =
        [
          ...wanted.matchAll(
            /do:(slow|long|hang|sleep|nap|ask|write|fail|limit|choose|plan|agent|shell|rename|danger|odd)/g,
          ),
        ].at(-1)?.[1] ?? (last.includes('"SQLite"') ? "slow" : "");
      if (what === "fail") {
        const error = { type: "invalid_request_error", message: "The test says no." };
        return Response.json({ type: "error", error }, { status: 400 });
      }
      if (what === "limit") {
        const error = { type: "rate_limit_error", message: "You have hit your limit." };
        return Response.json({ type: "error", error }, { status: 429, headers: { "x-should-retry": "false" } });
      }
      const command = COMMANDS[what];
      const planFile = what === "plan" && /\/[^\s"'\\]+\/plans\/[\w-]+\.md/.exec(JSON.stringify(body))?.[0];
      if (planFile) {
        mkdirSync(dirname(planFile), { recursive: true });
        writeFileSync(planFile, "# The plan\n\nOne step.\n");
      }
      const cwd = /Primary working directory: (.+)/.exec(JSON.stringify(body).replaceAll("\\n", "\n"))?.[1];
      const tool = command
        ? { name: "Bash", input: { command, description: "test" } }
        : what === "write"
          ? { name: "Write", input: { file_path: `${cwd}/notes.md`, content: "one\ntwo\nthree\n" } }
          : what === "choose"
            ? { name: "AskUserQuestion", input: { questions: QUESTIONS } }
            : what === "plan"
              ? { name: "ExitPlanMode", input: {} }
              : TOOLS[what];
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(out) {
          const send = (type: string, data: object) => {
            if (!req.signal.aborted)
              out.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
          };
          const block = (content_block: object) => send("content_block_start", { index: 0, content_block });
          const delta = (d: object) => send("content_block_delta", { index: 0, delta: d });
          if (what === "hang") await Bun.sleep(4000);
          send("message_start", { message: { ...message, id: `msg_${n}`, content: [], stop_reason: null, usage } });
          if (tool) {
            block({ type: "tool_use", id: `toolu_${n}`, name: tool.name, input: {} });
            delta({ type: "input_json_delta", partial_json: JSON.stringify(tool.input) });
          } else {
            block({ type: "text", text: "" });
            for (let i = 0; i < (LINES[what] ?? 1) && !req.signal.aborted; i++) {
              delta({ type: "text_delta", text: `Reply ${n}, line ${i}.\n` });
              if (LINES[what]) await Bun.sleep(300);
            }
          }
          send("content_block_stop", { index: 0 });
          send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage });
          send("message_stop", {});
          if (!req.signal.aborted) out.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked, offered, stop: () => void server.stop(true) };
}
