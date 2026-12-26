/**
 * Test preload (bunfig.toml). Isolates every test run from the user's real environment:
 * - CCX_HOME and HOME point into a fresh temp dir (never ~/.ccx or ~/.claude); CLAUDE_CONFIG_DIR is unset;
 * - CCX_TMUX_SOCKET is a private socket `ccx-test-<pid>`, killed on exit (never the default server);
 * - CCX_CLAUDE_BIN and CCX_CODEX_BIN are fake scripts (never the real `claude` or `codex`);
 * - CODEX_HOME is a temp dir too, and no key or marker of a real Codex is inherited;
 * - Tailscale detection is off (tests bind localhost only).
 */
import { afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), `ccx-test-${process.pid}-`));
const home = join(root, "home");
mkdirSync(home, { recursive: true });

// No Codex of the developer's: not its account or settings, nor what a Codex this runs inside of has set.
for (const name of Object.keys(process.env)) if (/^(CODEX|OPENAI)_/.test(name)) delete process.env[name];

const socket = `ccx-test-${process.pid}`;

Object.assign(process.env, {
  CCX_TEST_ROOT: root,
  CCX_HOME: join(root, "ccx-home"),
  HOME: home,
  CCX_TMUX_SOCKET: socket,
  CCX_CLAUDE_BIN: join(import.meta.dir, "fixtures", "fake-claude"),
  CCX_CODEX_BIN: join(import.meta.dir, "fixtures", "fake-codex"),
  CODEX_HOME: join(home, ".codex"),
  CCX_TAILSCALE: "off",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ccx test",
  GIT_AUTHOR_EMAIL: "test@ccx.invalid",
  GIT_COMMITTER_NAME: "ccx test",
  GIT_COMMITTER_EMAIL: "test@ccx.invalid",
});
// HOME is changed above, but Codex is a program of its own: nothing it writes may land in the real folder.
const real = join(userInfo().homedir, ".codex");
if (`${realpathSync(root)}/`.startsWith(`${real}/`)) throw new Error(`refusing to test inside ${real}`);
// Running the suite from inside tmux must not leak the outer server into tests.
delete process.env.TMUX;
delete process.env.TMUX_PANE;
// Claude Code's config dir follows HOME (the temp dir), never a CLAUDE_CONFIG_DIR of the developer's shell.
delete process.env.CLAUDE_CONFIG_DIR;

/**
 * Every tmux server this run started: the shared `ccx-test-<pid>` socket and the private `ccx-test-<pid>-<suffix>`
 * ones (tmux/testkit.ts). Never anything else: other processes' test servers are not ours to kill.
 */
function cleanup(): void {
  const dir = join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? ""}`);
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n === socket || n.startsWith(`${socket}-`));
  } catch {
    names = [socket];
  }
  for (const name of names) spawnSync("tmux", ["-L", name, "kill-server"], { stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
}

// bun test (1.4.x) does not emit process "exit" at the end of a run; a preload afterAll runs once after every
// test file. The exit handler stays as a fallback for other runners.
afterAll(cleanup);
process.on("exit", cleanup);
