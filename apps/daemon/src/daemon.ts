/**
 * Daemon main: config → store → tmux/git → ThreadService → server → recovery (SPEC §4, §4.6).
 *
 * - claude processes live in tmux, never as children of the daemon: stopping the daemon (SIGTERM,
 *   launchd restart, crash) kills nothing. stop() only closes the server and the database.
 * - Recovery runs after the server is listening (launches need the bound URL); threads whose
 *   window is gone come back as dormant windows without starting claude.
 */
import { systemClock } from "./clock";
import { type Config, type EnvSource, type LoadConfigOptions, loadConfig } from "./config";
import { LOOPBACK_V4 } from "./config/bind";
import { InMemoryEventBus } from "./events";
import { createWorktreeManager } from "./git";
import { createHookIngest } from "./hooks";
import { createIdProvider } from "./ids";
import type { Clock, RecoveryReport } from "./interfaces";
import { createRecovery } from "./recovery";
import { type RunningServer, startServer } from "./server";
import { createStore, type SqliteStore } from "./store";
import { DaemonThreadService } from "./threads";
import { createTmux } from "./tmux";

export const DAEMON_VERSION = "0.0.0";

export interface DaemonOptions {
  env?: EnvSource;
  /** Tailscale detection override (tests). */
  bind?: LoadConfigOptions["bind"];
  /** Overrides CCX_PORT; 0 = ephemeral (tests). */
  port?: number;
  clock?: Clock;
  /** Tmux paste delay override (tests). */
  submitDelayMs?: number;
  log?: (message: string, err?: unknown) => void;
}

export interface Daemon {
  readonly config: Config;
  readonly server: RunningServer;
  readonly store: SqliteStore;
  readonly threads: DaemonThreadService;
  readonly recovery: RecoveryReport;
  /** `http://127.0.0.1:<port>` — what claude windows get as CCX_DAEMON_URL. */
  readonly url: string;
  /** Close the server and the database. Never touches tmux. Idempotent. */
  stop(): Promise<void>;
}

const defaultLog = (message: string, err?: unknown) =>
  err === undefined ? console.error(`[ccx] ${message}`) : console.error(`[ccx] ${message}`, err);

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? defaultLog;
  const clock = opts.clock ?? systemClock;
  const config = await loadConfig({ env, ...(opts.bind ? { bind: opts.bind } : {}) });
  const store = createStore({ path: config.dbPath, clock });
  let server: RunningServer | undefined;
  try {
    const bus = new InMemoryEventBus({ clock, onListenerError: (err, e) => log(`listener failed on ${e.type}`, err) });
    const tmux = createTmux({
      socket: config.tmux.socket,
      sessionName: config.tmux.sessionName,
      ...(opts.submitDelayMs === undefined ? {} : { submitDelayMs: opts.submitDelayMs }),
    });
    let url = config.daemonUrl;
    const threads = new DaemonThreadService({
      store,
      tmux,
      worktrees: createWorktreeManager(),
      bus,
      ids: createIdProvider(),
      clock,
      launch: () => ({ claudeBin: config.claudeBin, daemonUrl: url, home: config.home }),
      ...(config.worktreeRoot ? { worktreeRoot: config.worktreeRoot } : {}),
      log,
    });
    server = startServer({
      hostnames: config.bindAddresses,
      port: opts.port ?? config.port,
      token: config.token,
      bus,
      threads,
      hooks: createHookIngest({ threads, clock }),
      clock,
      version: DAEMON_VERSION,
      log,
    });
    url = `http://${LOOPBACK_V4}:${server.port}`;
    let recovery: RecoveryReport = { windowsRecreated: [], resumed: [], agentsInterrupted: 0, orphanWindows: [] };
    try {
      recovery = await createRecovery({ store, tmux, threads, bus, clock, log }).reconcile();
    } catch (err) {
      // Keep serving (state is intact in SQLite); opening a thread retries its window.
      log("recovery failed", err);
    }

    const running = server;
    let stopped = false;
    return {
      config,
      server: running,
      store,
      threads,
      recovery,
      url,
      async stop() {
        if (stopped) return;
        stopped = true;
        await running.stop();
        store.close();
      },
    };
  } catch (err) {
    await server?.stop();
    store.close();
    throw err;
  }
}
