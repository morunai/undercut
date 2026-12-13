/**
 * Test helpers for the tmux / recovery / pty / attach suites. Every server lives on its own private socket
 * derived from testTmuxSocket() (`ccx-test-<pid>-<suffix>`), so global hooks set by configureServer never
 * reach the shared test socket or the user's servers. Requires the test/setup.ts preload.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, testTmuxSocket } from "../testing";

/** Private socket `ccx-test-<pid>-<suffix>`; kill it with killTestServer in afterAll. */
export function privateSocket(suffix: string): string {
  const socket = `${testTmuxSocket()}-${suffix}`;
  // Also on a crashed run: setup.ts only kills the shared `ccx-test-<pid>` server.
  process.once("exit", () => killTestServer(socket));
  return socket;
}

export function killTestServer(socket: string): void {
  if (!socket.startsWith("ccx-test-")) throw new Error(`refusing to kill non-test tmux socket "${socket}"`);
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
}

/** Raw tmux call on a test socket (assertions only). */
export function tmuxRaw(socket: string, ...args: string[]): string {
  if (!socket.startsWith("ccx-test-")) throw new Error(`refusing non-test tmux socket "${socket}"`);
  const r = spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

export async function waitUntil<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  ms = 5000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await Bun.sleep(25);
  }
}

/**
 * A stand-in "claude" (never the real one): records argv, cwd and selected env to `<dir>/<CCX_THREAD_ID>.json`
 * (or `$MARK` when set), prints a TUI-like idle prompt line `❯ ` and echoes what it reads.
 */
export function writeFakeTui(dir = tempDir("fake-tui-")): { bin: string; dir: string } {
  const bin = join(dir, "fake-tui");
  writeFileSync(
    bin,
    `#!/bin/sh
out="\${MARK:-${dir}/\${CCX_THREAD_ID:-none}.json}"
printf '{"argv":"%s","cwd":"%s","thread":"%s","claudecode":"%s","orca":"%s","pid":%s}\\n' "$*" "$(pwd)" "\${CCX_THREAD_ID:-}" "\${CLAUDECODE:-}" "\${ORCA_TEST:-}" "$$" >> "$out"
echo "fake-tui started: $*"
printf '❯ '
while IFS= read -r line; do
  echo "fake-tui got: $line"
  printf '❯ '
done
`,
  );
  chmodSync(bin, 0o755);
  return { bin, dir };
}
