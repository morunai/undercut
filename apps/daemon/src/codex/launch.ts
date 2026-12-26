/**
 * How a Codex thread starts (docs/architecture/daemon.md "Codex threads"): one `codex app-server` of its own on a unix
 * socket, and the real Codex terminal in the thread's window as that server's client. The daemon is a second client of
 * the same server, so nothing has to be read from the screen.
 *
 * The window runs a small script that starts both, because a window must be able to start without the daemon (a
 * placeholder released by a click after a restart of the Mac). The script `exec`s the terminal: the pane's process is
 * Codex itself, and the server, in the same process group, is hung up on together with it.
 *
 * No model, sandbox or approval flag and nothing that trusts a folder: the user's own Codex settings decide, also when
 * Claude may skip its questions on this Mac.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import type { LaunchMode } from "../interfaces";
import { promptText, sanitizePaste } from "../tmux/text";

/** What a thread's server needs to start the ccx MCP server (packages/hooks McpServerSpec, as command and arguments). */
export interface CodexMcpServer {
  command: string;
  args: readonly string[];
}

/** `$CCX_HOME/codex/run/<threadId>.sock`; its pid and output are next to it (`.pid`, `.log`). */
export function codexSocket(ccxHome: string, threadId: string): string {
  return join(codexRunDir(ccxHome), `${threadId}.sock`);
}

export function codexRunDir(ccxHome: string): string {
  return join(ccxHome, "codex", "run");
}

/** The words by which a process is known to be the server of this socket. */
export const serverArgs = (socket: string): string => `app-server --listen unix://${socket}`;

/**
 * $1 codex, $2 socket, $3 `-c` setting of the server or "", then the terminal's arguments.
 *
 * A server that is still there (its window was killed in the middle of a turn, which it finishes first) goes before the
 * new one starts, since only one may write a conversation: the first TERM lets it finish, the second does not. A pid
 * alone proves nothing, it may be somebody else's by now. The terminal exits at once when the socket is not there yet.
 */
const SCRIPT = `bin=$1 sock=$2 set=$3; shift 3
old() { p=$(cat "$sock.pid" 2>/dev/null) && case "$(ps -ww -o args= -p "$p" 2>/dev/null)" in
  *"app-server --listen unix://$sock"*) ;; *) false ;; esac; }
n=0
while [ $n -lt 40 ] && old; do
  case $n in 0 | 3) kill "$p" ;; 20) kill -9 "$p" ;; esac
  sleep .1; n=$((n + 1))
done
rm -f "$sock" "$sock.pid"
"$bin" app-server --listen "unix://$sock" \${set:+-c "$set"} </dev/null >"$sock.log" 2>&1 &
p=$!; echo "$p" >"$sock.pid"
n=0
while [ $n -lt 200 ] && [ ! -S "$sock" ] && kill -0 "$p" 2>/dev/null; do sleep .05; n=$((n + 1)); done
[ -S "$sock" ] && exec "$bin" --remote "unix://$sock" "$@"
echo "Codex did not start:"; tail -n 20 "$sock.log"; kill "$p" 2>/dev/null; exit 1`;

/** Conversation ids are Codex's UUIDs, never an option. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface CodexLaunch {
  /** Config.codexBin (CCX_CODEX_BIN). */
  codexBin: string;
  ccxHome: string;
  threadId: string;
  /** Always named: the terminal would otherwise work in its server's folder, not in its own. */
  cwd: string;
  mode: LaunchMode;
  prompt?: string;
  /** The prompt is a slash command on purpose. */
  asCommand?: boolean;
  mcp?: CodexMcpServer;
  /** What the MCP server is told: Codex starts it with next to nothing of its own environment. */
  mcpEnv: Readonly<Record<string, string>>;
}

/** argv of the window, and the prompt it takes as its last argument (threads/launch.ts passes a long one in a file). */
export function codexLaunch(o: CodexLaunch): { argv: string[]; prompt?: string } {
  mkdirSync(codexRunDir(o.ccxHome), { recursive: true, mode: 0o700 });
  const argv = ["/bin/sh", "-c", SCRIPT, "ccx-codex", o.codexBin, codexSocket(o.ccxHome, o.threadId)];
  argv.push(o.mcp ? `mcp_servers.ccx=${mcpTable(o.mcp, o.mcpEnv)}` : "", "-C", o.cwd);
  if (o.mode.kind !== "new") {
    // A fork's new id is Codex's to choose.
    if (!CONVERSATION_ID.test(o.mode.sessionId)) {
      throw new CcxError("bad_request", `invalid session id "${o.mode.sessionId}"`);
    }
    argv.push(o.mode.kind, o.mode.sessionId);
  }
  if (o.prompt === undefined || sanitizePaste(o.prompt).trim() === "") return { argv };
  return { argv: [...argv, "--"], prompt: promptText(o.prompt, { asCommand: o.asCommand === true }) };
}

/** An inline TOML table; JSON's strings are TOML's basic strings. Its tools need no approval: they are ccx's own. */
function mcpTable(mcp: CodexMcpServer, env: Readonly<Record<string, string>>): string {
  const s = (v: string) => JSON.stringify(v).replaceAll("\x7f", "\\u007f");
  const vars = Object.entries(env).map(([k, v]) => `${k}=${s(v)}`);
  return `{command=${s(mcp.command)},args=[${mcp.args.map(s).join(",")}],env={${vars.join(",")}},default_tools_approval_mode="approve"}`;
}
