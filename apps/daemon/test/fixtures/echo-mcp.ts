/** An MCP server of the user's own for the real Codex: one tool, `say`, that gives back what it is told. */
const answers: Record<string, (params: { protocolVersion?: string; arguments?: { text?: string } }) => object> = {
  initialize: (p) => ({
    protocolVersion: p.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "echo", version: "1" },
  }),
  "tools/list": () => ({
    tools: [
      {
        name: "say",
        description: "Says it",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
  }),
  "tools/call": (p) => ({ content: [{ type: "text", text: `said ${p.arguments?.text}` }] }),
};

export {};

for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = answers[method]?.(params ?? {});
  const error = { code: -32601, message: `no ${method}` };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error }) }));
}
