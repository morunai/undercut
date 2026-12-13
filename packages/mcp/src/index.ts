#!/usr/bin/env bun
/**
 * ccx MCP server entry point (stdio). Spawned by `claude`; inherits
 * CCX_THREAD_ID / CCX_DAEMON_URL from the tmux window the daemon created.
 *
 * stdout carries the MCP protocol only — never write anything else to it.
 * Diagnostics go to stderr and must never include the bearer token.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.ts";
import { createServer } from "./server.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createServer(config);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.stdin.on("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(transport);
}

main().catch((err: unknown) => {
  process.stderr.write(`ccx-mcp: fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
