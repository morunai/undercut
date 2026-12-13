import pkg from "../../package.json" with { type: "json" };
import { DaemonClient } from "./client";
import type { CliContext, CliDeps, CliIO, WsFactory, WsLike } from "./context";
import { CliError, EXIT } from "./errors";
import { PROJECT_USAGE, projectCommand } from "./project";
import { THREAD_USAGE, threadCommand } from "./thread";
import { tokenCommand } from "./token";
import { watchCommand } from "./watch";

export type { CliDeps, CliIO, DaemonRunner, DaemonRunOptions, WsFactory, WsLike } from "./context";
export { EXIT } from "./errors";

const USAGE = `usage: ccx <command>

commands:
  daemon                                  run the daemon in the foreground
  project add <path> [--name <name>]      register a repository
  project list                            list projects
  thread new <project> <title> [--prompt <text>]
  thread list [project]                   fork tree with status (↳ = fork)
  thread fork <thread> [--name <title>]
  thread rm <thread> [--force]
  thread prompt <thread> <text>
  thread open <thread>                    start claude in a dormant window (resumes its session)
  thread rename <thread> <title>
  watch [--json]                          stream daemon events
  token [--show]                          print the token file path
  version | help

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
      ctx.io.out(pkg.version);
      return EXIT.ok;
    case "daemon":
      return daemonCommand(ctx, rest);
    case "project":
      return projectCommand(ctx, rest);
    case "thread":
      return threadCommand(ctx, rest);
    case "watch":
      return watchCommand(ctx, rest);
    case "token":
      return tokenCommand(ctx, rest);
    default:
      throw new CliError(`unknown command "${cmd}"\n\n${USAGE}`, EXIT.usage);
  }
}

function helpFor(topic: string | undefined): string {
  if (topic === "project") return PROJECT_USAGE;
  if (topic === "thread") return THREAD_USAGE;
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
