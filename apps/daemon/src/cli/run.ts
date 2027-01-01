import pkg from "../../package.json" with { type: "json" };
import { type ScanPaths, scan } from "../usage/scan";
import { DAEMON_BUILD, DAEMON_BUILT_AT } from "../version";
import { ATTACH_USAGE, attachCommand, SSH_ATTACH_USAGE, sshAttachCommand } from "./attach";
import { DaemonClient } from "./client";
import type { CliContext, CliDeps, CliIO, WsFactory, WsLike } from "./context";
import { DOCTOR_USAGE, doctorCommand } from "./doctor";
import { CliError, EXIT } from "./errors";
import { GROUP_USAGE, groupCommand } from "./group";
import { INSTALL_USAGE, installCommand } from "./install";
import { LANES_USAGE, lanesCommand } from "./lanes";
import { PROJECT_USAGE, projectCommand } from "./project";
import { mcpCommand, SETUP_USAGE, setupCommand } from "./setup";
import { THREAD_USAGE, threadCommand } from "./thread";
import { TOKEN_USAGE, tokenCommand } from "./token";
import { watchCommand } from "./watch";

export type { CliDeps, CliIO, DaemonRunner, DaemonRunOptions, WsFactory, WsLike } from "./context";
export { EXIT } from "./errors";

const USAGE = `usage: ccx <command>

commands:
  daemon                                  run the daemon in the foreground
  project add <path> [--name <name>]      register a repository or a workspace folder of repositories
  project list                            list projects
  project rename <project> <name>         rename a project (display name only)
  project rm <project> [--force]          remove a project (--force: and its threads)
  thread new <project> <title> [--prompt <text>]
  thread new <project> <title> --terminal a terminal tab (login shell; \`claude\` there is tracked)
  thread list [project]                   fork tree with status (↳ = fork)
  thread fork <thread> [--name <title>]
  thread rm <thread> [--force]
  thread prompt <thread> <text> [--command]
  thread open <thread>                    start claude in a dormant window (resumes its session)
  thread rename <thread> <title>
  thread takeover <thread>                the session is open in another terminal: end it there, resume in ccx
  thread trust|pin|done|note <thread>     answer the trust dialog, pin, mark done, set a status note
  thread group <thread> <group> | --none  move a thread (with its forks) into a group / out of it
  group ls|add|rename|color|rm            thread groups of a project (ccx group --help)
  attach <thread|lane> [--no-open]        attach this terminal to the thread's claude / a lane shell (tmux -L ccx)
  lanes [thread] [--json]                 worktrees observed in workspace projects (ADR 0003)
  ssh-attach                              SSH forced command: attach for SSH_ORIGINAL_COMMAND="attach <id>"
  watch [--json]                          stream daemon events
  token [--path] | token rotate           print the token (--path: its file) / replace the token
  install [--apply] [--settings <path>] [--claude-md <path>]
                                          add hooks, statusline wrapper, CLAUDE.md line, MCP config (dry run by default)
  uninstall [--apply]                     remove exactly what install added
  doctor [--json]                         check versions, install state, daemon, token, Tailscale, launchd
  setup [--json] [--global-hooks]         install/upgrade ccx for this user and start it (LaunchAgent); idempotent
  setup --uninstall                       remove what setup installed (keeps data and running sessions)
  mcp                                     the stdio MCP server claude runs (--mcp-config)
  version [--json] | help

Run \`ccx <command> --help\` for options. The daemon URL is $CCX_DAEMON_URL or http://127.0.0.1:$CCX_PORT
(default port 47800); the token is read from $CCX_HOME/token (default ~/.ccx).`;

/** Bun's WebSocket accepts headers, so the token travels in Authorization, never in the URL. */
const defaultWs: WsFactory = (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike;

function withDefaults(deps: Partial<CliDeps>): CliDeps {
  return {
    env: deps.env ?? process.env,
    cwd: deps.cwd ?? process.cwd(),
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    ws: deps.ws ?? defaultWs,
    runDaemon: deps.runDaemon,
    confirm: deps.confirm,
    signal: deps.signal,
    exec: deps.exec,
    uid: deps.uid,
    platform: deps.platform,
    tailscale: deps.tailscale,
    kill: deps.kill,
  };
}

/** CLI entry; returns the process exit code. Errors are printed as `ccx: <message>`. */
export async function runCli(argv: readonly string[], io: CliIO, deps: Partial<CliDeps> = {}): Promise<number> {
  const full = withDefaults(deps);
  let client: DaemonClient | undefined;
  const ctx: CliContext = {
    ...full,
    io,
    client: () => {
      client ??= DaemonClient.fromEnv(full.env, full.fetch);
      return client;
    },
  };
  const [cmd = "help", ...rest] = argv;
  try {
    return await dispatch(ctx, cmd, rest);
  } catch (err) {
    if (err instanceof CliError) {
      io.err(`ccx: ${err.message}`);
      return err.exitCode;
    }
    io.err(`ccx: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.error;
  }
}

async function dispatch(ctx: CliContext, cmd: string, rest: string[]): Promise<number> {
  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
      ctx.io.out(helpFor(rest[0]));
      return EXIT.ok;
    case "version":
    case "--version":
    case "-v":
      // Plain version for scripts; `--json` adds the build id and time (what GET /v1/health reports).
      ctx.io.out(
        rest.includes("--json")
          ? JSON.stringify({ version: pkg.version, build: DAEMON_BUILD, builtAt: DAEMON_BUILT_AT })
          : pkg.version,
      );
      return EXIT.ok;
    case "daemon":
      return daemonCommand(ctx, rest);
    case "project":
      return projectCommand(ctx, rest);
    case "thread":
      return threadCommand(ctx, rest);
    case "group":
      return groupCommand(ctx, rest);
    case "watch":
      return watchCommand(ctx, rest);
    case "token":
      return tokenCommand(ctx, rest);
    case "install":
    case "uninstall":
      return installCommand(ctx, cmd, rest);
    case "doctor":
      return doctorCommand(ctx, rest);
    case "setup":
      return setupCommand(ctx, rest);
    case "mcp":
      return mcpCommand();
    case "attach":
      return attachCommand(ctx, rest);
    case "lanes":
      return lanesCommand(ctx, rest);
    // Internal: the daemon starts it (usage/service.ts).
    case "usage-scan":
      scan(JSON.parse(rest[0] ?? "") as ScanPaths);
      return EXIT.ok;
    case "ssh-attach":
      return sshAttachCommand(ctx, rest);
    default:
      throw new CliError(`unknown command "${cmd}"\n\n${USAGE}`, EXIT.usage);
  }
}

function helpFor(topic: string | undefined): string {
  if (topic === "project") return PROJECT_USAGE;
  if (topic === "thread") return THREAD_USAGE;
  if (topic === "group") return GROUP_USAGE;
  if (topic === "install" || topic === "uninstall") return INSTALL_USAGE;
  if (topic === "doctor") return DOCTOR_USAGE;
  if (topic === "setup") return SETUP_USAGE;
  if (topic === "attach") return ATTACH_USAGE;
  if (topic === "lanes") return LANES_USAGE;
  if (topic === "ssh-attach") return SSH_ATTACH_USAGE;
  if (topic === "token") return TOKEN_USAGE;
  return USAGE;
}

async function daemonCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    ctx.io.out("usage: ccx daemon\n\n  Runs the daemon in the foreground (launchd runs exactly this).");
    return EXIT.ok;
  }
  if (argv.length) throw new CliError(`usage: ccx daemon (unexpected "${argv[0]}")`, EXIT.usage);
  if (!ctx.runDaemon) {
    ctx.io.err("ccx daemon: daemon entry is not wired yet");
    return EXIT.notImplemented;
  }
  return ctx.runDaemon({ env: ctx.env, io: ctx.io, signal: ctx.signal });
}
