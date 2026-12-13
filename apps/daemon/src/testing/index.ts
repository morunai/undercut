/** Helpers for daemon tests. Requires the test/setup.ts preload (bunfig.toml). */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run tests through bunfig.toml (test/setup.ts preload)`);
  return value;
}

/** Private tmux socket for this test process (`ccx-test-<pid>`). Never the default server. */
export function testTmuxSocket(): string {
  const socket = required("CCX_TMUX_SOCKET");
  if (!socket.startsWith("ccx-test-")) throw new Error(`refusing non-test tmux socket "${socket}"`);
  return socket;
}

/** Fake `claude` script path (CCX_CLAUDE_BIN). */
export function fakeClaudeBin(): string {
  return required("CCX_CLAUDE_BIN");
}

/** Fresh directory under the per-run temp root (removed on exit). */
export function tempDir(prefix = "t-"): string {
  return mkdtempSync(join(required("CCX_TEST_ROOT"), prefix));
}
