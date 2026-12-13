/**
 * Test preload (bunfig.toml). Isolates every test run from the user's real environment:
 * - CCX_HOME and HOME point into a fresh temp dir (never ~/.ccx or ~/.claude);
 * - CCX_TMUX_SOCKET is a private socket `ccx-test-<pid>`, killed on exit (never the default server);
 * - CCX_CLAUDE_BIN is a fake script (never the real `claude`);
 * - Tailscale detection is off (tests bind localhost only).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), `ccx-test-${process.pid}-`));
const home = join(root, "home");
mkdirSync(home, { recursive: true });

const socket = `ccx-test-${process.pid}`;

Object.assign(process.env, {
  CCX_TEST_ROOT: root,
  CCX_HOME: join(root, "ccx-home"),
  HOME: home,
  CCX_TMUX_SOCKET: socket,
  CCX_CLAUDE_BIN: join(import.meta.dir, "fixtures", "fake-claude"),
  CCX_TAILSCALE: "off",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ccx test",
  GIT_AUTHOR_EMAIL: "test@ccx.invalid",
  GIT_COMMITTER_NAME: "ccx test",
  GIT_COMMITTER_EMAIL: "test@ccx.invalid",
});
// Running the suite from inside tmux must not leak the outer server into tests.
delete process.env.TMUX;
delete process.env.TMUX_PANE;

process.on("exit", () => {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
});
