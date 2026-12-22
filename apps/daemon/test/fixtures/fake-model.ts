/**
 * A streaming model for the real Claude Code: the newest prompt says what to answer.
 *   do:slow   twelve lines, one every 300 ms        do:hang   nothing for 4 s, then a line
 *   do:sleep  the Bash tool, `sleep 4`              do:ask    a Bash command that needs permission
 */
export interface FakeModel {
  url: string;
  /** What Claude Code sent since the last reply, per request. */
  asked: string[];
  stop(): void;
}

type Block = { type: string; text?: string; content?: string | Block[] };
type Body = {
  model: string;
  stream?: boolean;
  tools?: unknown[];
  messages: { role: string; content: string | Block[] }[];
};

const textOf = (content: string | Block[] | undefined): string =>
  typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? textOf(b.content)).join("\n");

const COMMANDS: Record<string, string> = { sleep: "sleep 4", ask: "mkdir -p asked && rmdir asked" };

export function startFakeModel(): FakeModel {
  const asked: string[] = [];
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
      const since = body.messages.findLastIndex((m) => m.role === "assistant") + 1;
      const last = body.messages
        .slice(since)
        .map((m) => textOf(m.content))
        .join("\n");
      const n = asked.push(last);
      const what = [...last.matchAll(/do:(slow|hang|sleep|ask)/g)].at(-1)?.[1] ?? "";
      const command = COMMANDS[what];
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
          if (command) {
            block({ type: "tool_use", id: `toolu_${n}`, name: "Bash", input: {} });
            delta({ type: "input_json_delta", partial_json: JSON.stringify({ command, description: "test" }) });
          } else {
            block({ type: "text", text: "" });
            for (let i = 0; i < (what === "slow" ? 12 : 1) && !req.signal.aborted; i++) {
              delta({ type: "text_delta", text: `Reply ${n}, line ${i}.\n` });
              if (what === "slow") await Bun.sleep(300);
            }
          }
          send("content_block_stop", { index: 0 });
          send("message_delta", { delta: { stop_reason: command ? "tool_use" : "end_turn" }, usage });
          send("message_stop", {});
          if (!req.signal.aborted) out.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => void server.stop(true) };
}
