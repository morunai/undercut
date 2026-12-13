#!/usr/bin/env bun
import { printable } from "../text";
import { runDaemon } from "./daemon";
import { runCli } from "./run";

// SIGINT/SIGTERM end long-running commands (`watch`, `daemon`) cleanly; a second SIGINT exits hard.
const abort = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (abort.signal.aborted) process.exit(130);
    abort.abort();
  });
}

const code = await runCli(
  process.argv.slice(2),
  // Titles, notes and error messages come from the daemon (and Claude via MCP): never let them
  // carry escape sequences into the user's terminal.
  { out: (line) => console.log(printable(line)), err: (line) => console.error(printable(line)) },
  {
    signal: abort.signal,
    // Bun's global confirm() reads y/N from stdin; only offered when a human is at a terminal.
    confirm: process.stdin.isTTY ? async (question) => confirm(question) : undefined,
    runDaemon,
  },
);
process.exit(code);
