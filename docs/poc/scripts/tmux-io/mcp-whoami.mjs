#!/usr/bin/env node
// Minimal hand-rolled stdio MCP server (newline-delimited JSON-RPC 2.0). Runs under node or bun.
// Tool `whoami` returns process.env.CCX_THREAD_ID. Logs every incoming message to $CCX_POC_MCP_LOG.
// Self-test:
//   printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' \
//     '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whoami","arguments":{}}}' | CCX_THREAD_ID=selftest node mcp-whoami.mjs
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const LOG = process.env.CCX_POC_MCP_LOG || "/tmp/ccx-poc-mcp.log";
const log = (o) => { try { appendFileSync(LOG, JSON.stringify({ ts: Date.now(), pid: process.pid, ...o }) + "\n"); } catch {} };
log({ start: true, CCX_THREAD_ID: process.env.CCX_THREAD_ID ?? null, CCX_DAEMON_URL: process.env.CCX_DAEMON_URL ?? null, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR ?? null, ppid: process.ppid, runtime: typeof Bun !== "undefined" ? "bun " + Bun.version : "node " + process.version });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  log({ in: msg.method ?? "response", id: msg.id ?? null, params: msg.method === "tools/call" ? msg.params : undefined, protocolVersion: msg.params?.protocolVersion });
  if (msg.id === undefined) return; // notification
  switch (msg.method) {
    case "initialize":
      return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ccx-poc", version: "0.0.1" } } });
    case "tools/list":
      return send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: "Return the ccx thread id this Claude session belongs to.", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] } });
    case "tools/call": {
      if (msg.params?.name !== "whoami") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
      const text = `CCX_THREAD_ID=${process.env.CCX_THREAD_ID ?? "<unset>"} CCX_DAEMON_URL=${process.env.CCX_DAEMON_URL ?? "<unset>"}`;
      return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
    }
    case "ping": return send({ jsonrpc: "2.0", id: msg.id, result: {} });
    default: return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found: " + msg.method } });
  }
});
