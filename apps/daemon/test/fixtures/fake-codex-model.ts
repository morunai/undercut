/**
 * A streaming model for the real Codex (the Responses API): the newest prompt says what to answer.
 *   slow 3          words for three seconds            limit      the usage limit of an account
 *   run CMD         the shell tool                     http500    a server error, which Codex tries again
 *   esc CMD         the same, asking to leave the sandbox (an approval)
 *   patch           the apply_patch tool, a new hello.txt
 *   askq            request_user_input, one question (plan mode only)
 *   pp              a reply with a proposed plan (a plan in plan mode)
 *   tool NAME JSON  any other tool; `server/name` for an MCP server's
 *   js CODE         the exec tool of models that call tools in code
 * Anything else, and what a tool gave back, is echoed. Codex also asks for a title of each new conversation. The text of
 * a handoff quotes such words and asks for none of it.
 */
type Item = { type: string; role?: string; content?: string | { type: string; text?: string }[]; output?: unknown };
type Body = { model: string; input?: Item[]; tools?: { name?: string; type: string; tools?: { name: string }[] }[] };

export interface Asked {
  /** The newest thing the user said. */
  user: string;
  model: string;
  /** The program Codex says it is. */
  originator: string | null;
  /** All of the request. */
  body: string;
}

export interface FakeCodexModel {
  url: string;
  asked: Asked[];
  /** Names of the tools Codex offered, all requests together; `namespace/name` in a namespace. */
  offered: Set<string>;
  stop(): void;
}

const textOf = (i: Item): string =>
  typeof i.content === "string" ? i.content : (i.content ?? []).map((c) => c.text ?? `[${c.type}]`).join(" ");

function limits(usedPercent: string): Record<string, string> {
  const now = Math.floor(Date.now() / 1000);
  return {
    "x-codex-primary-used-percent": usedPercent,
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(now + 3600),
    "x-codex-secondary-used-percent": "12",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String(now + 360_000),
  };
}

/** The tool call the prompt asks for; undefined: a plain reply. */
function callFor(user: string): Record<string, unknown> | undefined {
  const fn = (name: string, args: unknown, namespace?: string) => ({
    type: "function_call",
    name,
    ...(namespace ? { namespace } : {}),
    arguments: JSON.stringify(args),
  });
  const custom = (name: string, input: string) => ({ type: "custom_tool_call", name, input });
  const [, word, rest = ""] = /^(\S+)\s*([\s\S]*)$/.exec(user) ?? [];
  switch (word) {
    case "run":
      return fn("exec_command", { cmd: rest });
    case "esc":
      return fn("exec_command", {
        cmd: rest,
        sandbox_permissions: "require_escalated",
        justification: "May this run outside the sandbox?",
      });
    case "patch":
      return custom("apply_patch", "*** Begin Patch\n*** Add File: hello.txt\n+hi\n*** End Patch");
    case "askq":
      return fn("request_user_input", {
        questions: [
          {
            id: "color",
            header: "Color",
            question: "Which color?",
            options: [
              { label: "Red (Recommended)", description: "warm" },
              { label: "Blue", description: "cold" },
            ],
          },
        ],
      });
    case "tool": {
      const [, name = "", args = "{}"] = /^(\S+)\s*([\s\S]*)$/.exec(rest) ?? [];
      const slash = name.indexOf("/");
      return slash < 0 ? fn(name, JSON.parse(args)) : fn(name.slice(slash + 1), JSON.parse(args), name.slice(0, slash));
    }
    case "js":
      return custom("exec", rest);
    default:
      return undefined;
  }
}

export function startFakeCodexModel(): FakeCodexModel {
  const asked: Asked[] = [];
  const offered = new Set<string>();
  let n = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || !path.endsWith("/responses")) return new Response("{}", { status: 404 });
      const id = ++n;
      const body = await req.text();
      const { model, input = [], tools = [] } = JSON.parse(body) as Body;
      for (const t of tools) {
        if (t.name && !t.tools) offered.add(t.name);
        for (const inner of t.tools ?? []) offered.add(`${t.name}/${inner.name}`);
      }
      // What Codex adds itself (the environment, AGENTS.md) comes as the user's too, in tags.
      const at = input.findLastIndex((i) => i.type === "message" && i.role === "user" && !textOf(i).startsWith("<"));
      const user = at < 0 ? "" : textOf(input[at] as Item);
      asked.push({ user, model, originator: req.headers.get("originator"), body });
      const wanted = user.startsWith("[Undercut handoff ") ? "" : user;
      if (/\blimit\b/.test(wanted)) {
        const error = {
          type: "usage_limit_reached",
          message: "The usage limit has been reached",
          plan_type: "plus",
          resets_at: Math.floor(Date.now() / 1000) + 3600,
          resets_in_seconds: 3600,
        };
        return Response.json({ error }, { status: 429, headers: limits("100") });
      }
      if (/\bhttp500\b/.test(wanted)) return new Response("boom", { status: 500 });

      const results = input.slice(at + 1).filter((i) => i.type.endsWith("_output"));
      const call = results.length === 0 ? callFor(wanted) : undefined;
      const slow = Number(/\bslow (\d+)/.exec(wanted)?.[1] ?? 0);
      let words = [`Echo ${id}: ${user.slice(-200)}`];
      if (results.length > 0) words = [`Done ${id}: ${JSON.stringify(results.at(-1)?.output).slice(0, 300)}`];
      else if (wanted.startsWith("pp")) {
        words = ["Here is the plan.\n<proposed_plan>\n# Test plan\n- step A\n- step B\n</proposed_plan>"];
      } else if (slow > 0) words = Array.from({ length: slow * 4 }, (_, i) => `word${i} `);

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(out) {
          const say = (o: { type: string; [key: string]: unknown }) => {
            if (!req.signal.aborted) out.enqueue(encoder.encode(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`));
          };
          say({ type: "response.created", response: { id: `resp_${id}` } });
          if (call) {
            const item = { ...call, id: `item_${id}`, call_id: `call_${id}` };
            say({ type: "response.output_item.added", output_index: 0, item });
            say({ type: "response.output_item.done", output_index: 0, item });
          } else {
            const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [] as unknown[] };
            say({ type: "response.output_item.added", output_index: 0, item });
            for (const delta of words) {
              if (req.signal.aborted) return;
              const where = { item_id: item.id, output_index: 0, content_index: 0 };
              say({ type: "response.output_text.delta", ...where, delta });
              if (slow > 0) await Bun.sleep(250);
            }
            item.content = [{ type: "output_text", text: words.join("") }];
            say({ type: "response.output_item.done", output_index: 0, item });
          }
          const usage = {
            input_tokens: 1000 + id,
            input_tokens_details: { cached_tokens: 10 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 1020 + id,
          };
          say({ type: "response.completed", response: { id: `resp_${id}`, usage } });
          if (!req.signal.aborted) out.close();
        },
      });
      return new Response(stream, { headers: { ...limits("42.5"), "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, asked, offered, stop: () => void server.stop(true) };
}
