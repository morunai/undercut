/**
 * Daemon main (SPEC §4, §4.6; docs/architecture/daemon.md). Start-up order:
 *
 *   config → store → bus / audit / tmux (`-L ccx`) / git → ThreadService, PermissionBroker, transcripts
 *   (tailer, AgentTracker, ForkDetector), HookIngest, PTY bridge → server bound with its gate CLOSED (every
 *   route but /v1/health answers 503) → recovery (D29 lazy placeholders, D21, stale permissions) → gate
 *   opens → transcript tailer + pane monitor + lane tracker (ADR 0003) start.
 *
 * The server binds before recovery only so that an ephemeral port (tests) is known: lazy placeholders embed
 * CCX_DAEMON_URL. Nothing is served until recovery finished ("reconcile before serving"); hooks that arrive
 * meanwhile get 503 and fail safe (the TUI keeps its own prompt).
 *
 * claude processes live in tmux, never as children of the daemon: stopping the daemon (SIGTERM, launchd
 * restart, crash) kills nothing. stop() closes terminals, the server, watchers and the database only.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { RecoveryInfo, RecoveryTerminal, ShellCount, Thread } from "@ccx/protocol";
import { FolderAccess, type FolderProbe, folderGate, setFolderGate } from "./access";
import { FullDiskAccess } from "./access/helper";
import { agentSignalsFromHook } from "./agents";
import { AgentsInfo } from "./agents-info";
import { systemClock } from "./clock";
import { codexHistoryDir } from "./codex/history";
import { CodexLink } from "./codex/link";
import { CodexLinks } from "./codex/links";
import { codexPlanBox } from "./codex/screen";
import { type Config, type EnvSource, ensureToken, type LoadConfigOptions, loadConfig } from "./config";
import { findTailscale, LOOPBACK_V4, resolveBindAddresses, tailscaleFromCli } from "./config/bind";
import { servesDaemonPort, TailscaleWhois, tailscaleJsonRunner } from "./config/whois";
import { CcxError } from "./errors";
import { InMemoryEventBus } from "./events";
import { RemoteFiles } from "./files/service";
import { createWorktreeManager } from "./git";
import { createBranchGit } from "./git/branches";
import { WorktreeWatch } from "./git/watch";
import { Handoffs, handoffArrived } from "./handoff/service";
import { createHookIngestService, createStopExporter, createUnmanagedSessions, type DaemonHookIngest } from "./hooks";
import { createIdProvider } from "./ids";
import { claudeConfigDir, ensureLaunchSettings, ensureMcpConfig, extractHookBins } from "./install";
import { defaultExec, whichIn } from "./install/doctor";
import { OutsideSessions } from "./install/outside";
import { checkCodex, checkPrerequisites, MANAGED_SETTINGS, PrerequisiteCache } from "./install/prereqs";
import { currentSource } from "./install/setup";
import type { Clock, RecoveryReport } from "./interfaces";
import { JobService } from "./jobs/service";
import { LANE_ID_RE, LaneTracker } from "./lanes";
import { childLinkTargets } from "./lanes/scan";
import { checkReachability, PairingService } from "./pairing";
import { auditPath, createFileAuditLog, createPermissionBroker, type DaemonPermissionBroker } from "./permissions";
import { PtyWsHandler, TmuxPtyBridge } from "./pty";
import { createGhRunner } from "./pull-requests/github";
import { PullRequestTracker } from "./pull-requests/tracker";
import { createRecovery, summarizeRecovery, TmuxWatchdog } from "./recovery";
import { type RunningServer, startServer } from "./server";
import { createStore, type SqliteStore } from "./store";
import { isAlive } from "./system/ended";
import { AuxTerminals, TERMINAL_ID_RE } from "./terminals";
import { DaemonThreadService, type LaunchContext } from "./threads";
import { ActivityMonitor } from "./threads/activity";
import { createClaudeProbe } from "./threads/adopt";
import { AgentWall } from "./threads/agent-wall";
import { BranchTracker } from "./threads/branch-tracker";
import { ThreadChangesReader } from "./threads/changes";
import { allowsUnasked, bypassAccepted, ClaudeSettings } from "./threads/claude-settings";
import { ElsewhereTracker } from "./threads/elsewhere";
import { HistoryService } from "./threads/history";
import { ThreadMessages } from "./threads/messages";
import { ModelList } from "./threads/models";
import { PaneMonitor } from "./threads/monitor";
import { NeedsInputWatcher } from "./threads/needs-input";
import { ensureTerminalFiles, type TerminalPaths } from "./threads/terminal";
import { TitleMonitor } from "./threads/titles";
import { WorktreeTracker } from "./threads/worktree-tracker";
import { createTmuxServer } from "./tmux";
import { CODEX_MARKERS, SESSION_MARKERS } from "./tmux/env";
import { TmuxFeed } from "./tmux/feed";
import { createTranscripts, type Transcripts } from "./transcripts";
import { agentHomes, UsageService } from "./usage/service";
import { DAEMON_BUILD, DAEMON_CAPABILITIES, DAEMON_VERSION } from "./version";

export { DAEMON_BUILD, DAEMON_VERSION } from "./version";

export interface DaemonOptions {
  env?: EnvSource;
  /** Tailscale detection override (tests). */
  bind?: LoadConfigOptions["bind"];
  /** Overrides CCX_PORT; 0 = ephemeral (tests). */
  port?: number;
  clock?: Clock;
  /** Tmux paste delay override (tests). */
  submitDelayMs?: number;
  /** The helper app launchd runs this daemon through (access/helper.ts). */
  helper?: string;
  /** Working-indicator poll period while a thread is working (default 1000 ms; 0 = off). */
  activityMs?: number;
  /** Open-elsewhere process scan period (default 10 000 ms; 0 = only on demand / hooks). */
  elsewhereMs?: number;
  /** Pane monitor period (default 2000 ms; 0 = off). */
  paneMonitorMs?: number;
  /** Check tmux / claude / git for health (default true; tests that must never run a tool pass false). */
  prerequisites?: boolean;
  /** Terminal tab title refresh period (default 3000 ms; 0 = off). */
  titleMs?: number;
  /** needs_input screen check period (threads/needs-input.ts; default 2000 ms; 0 = off). */
  needsInputMs?: number;
  /** How often to look for Codex servers whose window is gone (codex/links.ts; default 3000 ms; 0 = off). */
  codexLinksMs?: number;
  /** Child terminals' jobs and listening ports (terminals/service.ts). Default 3000 ms; 0 disables. */
  terminalMonitorMs?: number;
  /** tmux server watchdog period (default 1000 ms; 0 = off): a lost server is rebuilt while the daemon runs. */
  tmuxWatchMs?: number;
  /** How long recovery waits for a resumed claude to come up before listing it as ready to resume (default 12 s). */
  resumeVerifyMs?: number;
  /** ADR 0003 lane scan period (default 30 s; 0 = only hook-triggered scans). */
  laneScanMs?: number;
  /** Branch tracking HEAD read interval (default 15000; 0 disables the timer, hooks still trigger it). */
  branchScanMs?: number;
  /** How often to look whether a repository's pull requests are due (default 30 s; 0 = off: gh is never run). */
  pullRequestMs?: number;
  /** Tailscale re-detection period for the remote listener (ADR 0002 C3; default 30 s; 0 = off). */
  tailscalePollMs?: number;
  /** D30 trust probe after launches (default 20 × 500 ms; false = off). */
  trustProbe?: { attempts: number; intervalMs: number } | false;
  /** Pass `--settings $CCX_HOME/launch-settings.json` with ccx's hooks to launched claude (default true). */
  launchHooks?: boolean;
  /** Pass `--mcp-config $CCX_HOME/mcp.json` (the ccx MCP server, D33) to launched claude (default true). */
  mcp?: boolean;
  /** Override the Claude projects dir watched by the tailer (default CCX_CLAUDE_PROJECTS_DIR or ~/.claude/projects). */
  claudeProjectsDir?: string;
  /**
   * macOS privacy folders (access/folders.ts). Default: on for darwin, home = env HOME, `/bin/ls` probes, 2 s
   * start-up wait. `false` = off (nothing is treated as protected).
   */
  folderAccess?:
    | false
    | {
        enabled?: boolean;
        home?: string;
        probe?: FolderProbe;
        startupWaitMs?: number;
        waitMs?: number;
        recheckMs?: number;
      };
  log?: (message: string, err?: unknown) => void;
}

export interface Daemon {
  readonly config: Config;
  readonly server: RunningServer;
  readonly store: SqliteStore;
  readonly threads: DaemonThreadService;
  readonly permissions: DaemonPermissionBroker;
  readonly hooks: DaemonHookIngest;
  readonly transcripts: Transcripts;
  readonly lanes: LaneTracker;
  /** Child terminals of threads (AuxTerminal). */
  readonly terminals: AuxTerminals;
  readonly elsewhere: ElsewhereTracker;
  /** Pairing window, pending claims and paired devices. */
  readonly pairing: PairingService;
  /** Working indicators; undefined when disabled (activityMs: 0). */
  readonly activity: ActivityMonitor | undefined;
  readonly recovery: RecoveryReport;
  /** macOS privacy folders the daemon needs and whether it may access them. */
  readonly folderAccess: FolderAccess;
  /** `http://127.0.0.1:<port>` — what claude windows get as CCX_DAEMON_URL. */
  readonly url: string;
  /**
   * Re-read `$CCX_HOME/token` (after `ccx token rotate`, SIGHUP) and switch the server to it; open sockets close
   * with 4401 (ADR 0002 C13/C24). Returns true when the token changed.
   */
  reloadToken(): boolean;
  /** Close terminals, the server, watchers and the database. Never touches tmux or claude. Idempotent. */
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
  const cleanups: (() => Promise<void> | void)[] = [];
  let server: RunningServer | undefined;
  try {
    // Before anything touches project folders: sync fs on a TCC-protected folder must never block the loop.
    const fa = opts.folderAccess === false ? { enabled: false } : (opts.folderAccess ?? {});
    const folderAccess = new FolderAccess({
      ...(fa.enabled !== undefined ? { enabled: fa.enabled } : {}),
      ...((fa.home ?? env.HOME) ? { home: (fa.home ?? env.HOME) as string } : {}),
      ...(fa.probe ? { probe: fa.probe } : {}),
      ...(fa.waitMs !== undefined ? { waitMs: fa.waitMs } : {}),
      ...(fa.recheckMs !== undefined ? { recheckMs: fa.recheckMs } : {}),
      registeredPaths: () => {
        const projects = store.listProjects();
        const paths = projects.map((p) => p.repoPath);
        // Workspace children that are symlinks (e.g. into ~/Desktop): their targets need access too.
        for (const p of projects) if (p.kind === "workspace" && !p.home) paths.push(...childLinkTargets(p.repoPath));
        for (const t of store.listThreads({})) {
          if (t.unmanaged) continue;
          if (t.cwd) paths.push(t.cwd);
          if (t.worktreePath) paths.push(t.worktreePath);
        }
        if (config.worktreeRoot) paths.push(config.worktreeRoot);
        return paths;
      },
      log,
    });
    const previousGate = setFolderGate(folderAccess);
    cleanups.push(() => {
      folderAccess.stop();
      setFolderGate(previousGate === folderAccess ? undefined : previousGate);
    });
    const bus = new InMemoryEventBus({ clock, onListenerError: (err, e) => log(`listener failed on ${e.type}`, err) });
    const ids = createIdProvider();
    const audit = createFileAuditLog({ path: auditPath(config.home), clock, log });
    const tmux = createTmuxServer({
      socket: config.tmux.socket,
      sessionName: config.tmux.sessionName,
      ...(opts.submitDelayMs === undefined ? {} : { submitDelayMs: opts.submitDelayMs }),
      ...(opts.helper ? { helper: opts.helper } : {}),
    });
    const fullDiskAccess = opts.helper
      ? new FullDiskAccess({ helper: opts.helper, serverPid: () => tmux.serverPid() })
      : undefined;
    // The first check also lists the helper in System Settings, where the user can then turn it on.
    void fullDiskAccess?.refresh();

    // What the periodic jobs below read of tmux: one listing for all of them, renewed when something changed.
    const tmuxFeed = new TmuxFeed({ tmux });

    // What every launched claude gets (D27, D33, hooks for managed threads). Written once per start.
    // Hook scripts on disk: packages/hooks/bin from source; the binary's embedded copies in $CCX_HOME/hooks.
    const hookBinDir = opts.launchHooks === false ? undefined : dirname(extractHookBins(config.home).hookBin);
    // The user's own Claude Code settings (their statusLine is what the launch relay runs).
    const userSettingsPath = join(claudeConfigDir(env.HOME ?? homedir(), env), "settings.json");
    const settingsPath =
      hookBinDir === undefined
        ? undefined
        : ensureLaunchSettings(config.home, { binDir: hookBinDir, userSettingsPath });
    let mcpConfig: string | undefined;
    if (opts.mcp !== false) {
      try {
        mcpConfig = ensureMcpConfig(config.home);
      } catch (err) {
        log("MCP config not written; claude starts without the ccx MCP tools", err);
      }
    }
    let terminal: TerminalPaths | undefined;
    try {
      terminal = ensureTerminalFiles(config.home);
    } catch (err) {
      log("terminal shim not written; terminal threads are unavailable", err);
    }
    let url = config.daemonUrl;
    // Known once the prerequisites were checked.
    let claudeVersion: () => string | undefined = () => undefined;
    const launch = (): LaunchContext => {
      // The user's statusLine may have changed since the last launch (the relay runs their command).
      if (hookBinDir !== undefined) {
        try {
          const version = claudeVersion();
          ensureLaunchSettings(config.home, {
            binDir: hookBinDir,
            userSettingsPath,
            ...(version ? { claudeVersion: version } : {}),
          });
        } catch (err) {
          log("launch settings not refreshed; claude starts with the previous ones", err);
        }
      }
      // Back if something removed it (`ccx uninstall --apply`, by hand): claude is passed its path.
      if (opts.mcp !== false) {
        try {
          mcpConfig = ensureMcpConfig(config.home);
        } catch (err) {
          log("MCP config not refreshed", err);
        }
      }
      return launchContext();
    };
    const claudeSettings = new ClaudeSettings(config.home, log);
    const claudePermissions = () => {
      const s = claudeSettings.get();
      return { ...s, offerBypass: s.offerBypass && bypassAccepted(userSettingsPath, MANAGED_SETTINGS) };
    };
    const launchContext = (): LaunchContext => ({
      permissions: claudePermissions(),
      ...(terminal ? { terminal } : {}),
      claudeBin: config.claudeBin,
      codexBin: config.codexBin,
      daemonUrl: url,
      home: config.home,
      ...(mcpConfig ? { mcpConfig } : {}),
      ...(settingsPath ? { settingsPath } : {}),
    });

    // Late-bound collaborators (ThreadService ⇄ transcripts ⇄ broker reference each other).
    let transcripts: Transcripts | undefined;
    let broker: DaemonPermissionBroker | undefined;
    const sessionExists = async (sessionId: string) =>
      transcripts?.tailer.locate(sessionId).then(
        (path) => path !== undefined,
        (err) => err instanceof CcxError && err.code === "conflict", // it exists, more than once
      ) ?? false;

    const worktrees = createWorktreeManager();
    // The trackers' periodic passes: git runs only when a worktree, its branch or its files may have changed.
    const watchedWorktrees = new WorktreeWatch({ git: worktrees, log });
    cleanups.push(() => watchedWorktrees.stop());
    // ADR 0003: lanes of workspace projects (observed git worktrees; never created or removed by ccx).
    const lanes = new LaneTracker({
      store,
      git: watchedWorktrees,
      bus,
      clock,
      tmux,
      ...(opts.laneScanMs !== undefined ? { intervalMs: opts.laneScanMs } : {}),
      log,
    });
    cleanups.push(() => lanes.stop());
    // Child terminals: plain login shells of a thread in tmux windows of kind `aux`.
    const terminals = new AuxTerminals({
      store,
      bus,
      ids,
      clock,
      tmux,
      windows: () => tmuxFeed.listWindows(),
      lane: (laneId) => lanes.get(laneId),
      ...(env.HOME ? { home: env.HOME } : {}),
      ...(opts.terminalMonitorMs !== undefined ? { intervalMs: opts.terminalMonitorMs } : {}),
      log,
    });
    cleanups.push(() => terminals.stop());

    // Pull requests of the threads' branches, read with the user's gh.
    const pullRequests =
      opts.pullRequestMs === 0
        ? undefined
        : new PullRequestTracker({
            store,
            lanes,
            bus,
            clock,
            gh: createGhRunner(env),
            git: createBranchGit(),
            ...(opts.pullRequestMs !== undefined ? { intervalMs: opts.pullRequestMs } : {}),
            log,
          });
    if (pullRequests) cleanups.push(() => pullRequests.stop());

    // What each thread's work changed (git), read only when a client asks; a turn's end makes the answer new.
    const changes = new ThreadChangesReader({ store, clock });
    cleanups.push(bus.on("thread.status", (e) => changes.forget(e.payload.threadId)));

    const paneOf = (threadId: string) => store.getThread(threadId)?.tmuxPaneId ?? "";
    const codex = new CodexLinks({
      ccxHome: config.home,
      ...(opts.codexLinksMs !== undefined ? { intervalMs: opts.codexLinksMs } : {}),
      link: (server) => {
        if (store.getThread(server.threadId)?.agent !== "codex") return undefined;
        return new CodexLink({
          ...server,
          ccxHome: config.home,
          store,
          threads,
          hooks,
          bus,
          clock,
          pendingPermissions: (threadId) => broker?.pendingCount(threadId) ?? 0,
          planBox: {
            shown: async () => codexPlanBox(await tmux.capturePane(paneOf(server.threadId))),
            dismiss: () => tmux.sendKeysToPane(paneOf(server.threadId), ["Escape"]),
          },
          activity: (threadId, a) => activity?.report(threadId, a),
          log,
        });
      },
      log,
    });
    cleanups.push(() => codex.stop());

    let activity: ActivityMonitor | undefined;
    let turnWatcher: NeedsInputWatcher | undefined;
    const recheckTurn = (threadId: string, opts?: { ended?: boolean }) => {
      if (!store.getThread(threadId)?.agent) return turnWatcher?.recheck(threadId, opts) ?? false;
      // Codex says when a turn is over; nothing has to be waited for.
      if (!opts?.ended) codex.recheck(threadId);
      return false;
    };
    let lastRecovery: RecoveryInfo | undefined;
    let handoffs: Handoffs | undefined;
    let messages: ThreadMessages | undefined;
    // Created below (it needs `threads`); the thread service asks it about outside claude processes.
    let elsewhereTracker: ElsewhereTracker | undefined;
    // Linked worktrees of repo projects (ccx-made and external), observed only.
    const worktreeTracker = new WorktreeTracker({
      store,
      git: worktrees,
      watched: watchedWorktrees,
      bus,
      ...(opts.laneScanMs !== undefined ? { intervalMs: opts.laneScanMs } : {}),
      log,
    });
    cleanups.push(() => worktreeTracker.stop());
    const threads = new DaemonThreadService({
      store,
      projectWorktrees: worktreeTracker,
      tmux,
      worktrees,
      lanes: () => lanes.list(),
      childRepos: (projectId) => lanes.childRepos(projectId),
      laneScan: () => lanes.scan(),
      terminals,
      agents: {
        current: () => agentsInfo.current(),
        refresh: () => agentsInfo.refresh(),
      },
      codex,
      activities: () => activity?.list() ?? [],
      pullRequests: () => {
        pullRequests?.viewed();
        return pullRequests?.list() ?? [];
      },
      waits: () => messages?.list() ?? [],
      recovery: () => lastRecovery,
      bus,
      ids,
      clock,
      launch,
      sessionExists,
      recheckTurn,
      prompted: (threadId, prompt) => handoffs?.prompted(threadId, prompt),
      pendingPermissions: (threadId) => broker?.pendingCount(threadId) ?? 0,
      claudePids: (sessionId) => elsewhereTracker?.pidsOf(sessionId) ?? [],
      // Move into ccx: claude processes in a folder, with the session their hooks reported per pid.
      claudeProbe: createClaudeProbe({ sessionOfPid: (pid) => elsewhereTracker?.sessionOfPid(pid) }),
      refreshElsewhere: async () => (elsewhereTracker ? elsewhereTracker.scan() : true),
      audit,
      ...(opts.trustProbe !== undefined ? { trustProbe: opts.trustProbe } : {}),
      ...(env.HOME ? { home: env.HOME } : {}),
      ...(config.worktreeRoot ? { worktreeRoot: config.worktreeRoot } : {}),
      ...(config.branchPrefix ? { branchPrefix: config.branchPrefix } : {}),
      ...(config.syncSessionTitle
        ? { sessionTitles: { locate: async (sessionId: string) => transcripts?.tailer.locate(sessionId) } }
        : {}),
      log,
    });
    cleanups.push(() => threads.dispose());
    // Thread.branch follows `git switch` / `git branch -m` in thread worktrees (hooks + a periodic HEAD read).
    const branches = new BranchTracker({
      store,
      sync: (threadId) => threads.syncBranch(threadId),
      ...(opts.branchScanMs !== undefined ? { intervalMs: opts.branchScanMs } : {}),
      log,
    });
    cleanups.push(() => branches.stop());

    broker = createPermissionBroker({ store, bus, clock, threads, audit, log });
    const permissions = broker;
    cleanups.push(() => permissions.dispose());

    const unmanaged = createUnmanagedSessions({ store, bus, ids, clock });
    mkdirSync(codexHistoryDir(config.home), { recursive: true, mode: 0o700 });
    transcripts = createTranscripts({
      store,
      bus,
      clock,
      log,
      env,
      forkSink: threads,
      unmanaged,
      searchedPath: join(config.home, "lineage-searched.json"),
      ...(config.syncSessionTitle ? { titles: threads } : {}),
      ...(opts.claudeProjectsDir ? { projectsDir: opts.claudeProjectsDir } : {}),
      ownDirs: [codexHistoryDir(config.home)],
    });
    const tx = transcripts;
    cleanups.push(() => tx.stop());

    const elsewhere = new ElsewhereTracker({
      store,
      bus,
      tmux: tmuxFeed,
      clock,
      threads,
      ...(opts.elsewhereMs !== undefined ? { intervalMs: opts.elsewhereMs } : {}),
      log,
    });
    cleanups.push(() => elsewhere.stop());
    elsewhereTracker = elsewhere;

    const interrupted = (sessionId: string, at: number) =>
      tx.pipeline.interruptSession(sessionId, at).catch((err) => log("interrupting agents failed", err));
    const exporter = createStopExporter({ fallbackDir: config.exportsDir, log });
    const hooks = createHookIngestService({
      onClaudePid: (pid, sid) => elsewhere.notePid(pid, sid),
      // A completed turn proves claude is signed in (settings-based keys, helpers, anything not readable here).
      onTurnCompleted: (threadId) => {
        if (!store.getThread(threadId)?.agent) prerequisites.verifySignIn();
      },
      onTurnFailed: (threadId, text, at) => threads.turnFinished(threadId, text, at, true),
      recheckTurn,
      store,
      bus,
      threads,
      clock,
      ids,
      exportsDir: config.exportsDir,
      // The one place a finished turn comes with its reply.
      exporter: {
        export: (thread, message, at) => {
          threads.turnFinished(thread.id, message, at);
          return exporter.export(thread, message, at);
        },
      },
      permissions,
      allowsUnasked: (thread, request) => {
        if (thread.agent) return false; // what the user allows Claude is not said of others
        const folders = new Set([request.cwd, thread.cwd, thread.worktreePath].filter((d) => d !== undefined));
        const own = [...folders].flatMap((d) => [
          join(d, ".claude/settings.json"),
          join(d, ".claude/settings.local.json"),
        ]);
        return allowsUnasked(claudeSettings.get(), request, [userSettingsPath, MANAGED_SETTINGS, ...own]);
      },
      agents: tx.agents,
      agentSignals: agentSignalsFromHook,
      // D21: re-read the jsonl for terminal records first, then interrupt what is still open.
      interruptSession: (sessionId, _threadId, at) => {
        void interrupted(sessionId, at);
      },
      unmanaged,
      audit,
      tailer: tx.tailer,
      lanes,
      branches: {
        observeHook: (input) => {
          branches.observeHook(input);
          pullRequests?.observeHook(input);
          const projectId = store.getThread(input.threadId)?.projectId;
          if (projectId) worktreeTracker.observeHook({ ...input, projectId });
        },
      },
      log,
    });
    cleanups.push(() => hooks.whenIdle());
    cleanups.push(() => hooks.close());

    const pty = new PtyWsHandler(
      new TmuxPtyBridge({
        tmux,
        resolveWindow: (threadId) => {
          // ADR 0003: a lane id targets the lane's shell window (made by onOpen below).
          if (LANE_ID_RE.test(threadId)) return threadId;
          if (TERMINAL_ID_RE.test(threadId)) return terminals.windowOf(threadId);
          const thread = store.getThread(threadId);
          if (!thread) throw new CcxError("not_found", `thread ${threadId} not found`);
          if (thread.unmanaged || !thread.tmuxWindow) {
            throw new CcxError("conflict", `thread ${threadId} is an unmanaged session: no terminal`);
          }
          return thread.tmuxWindow;
        },
        // Restart an exited claude / re-run a pending fork before showing the window (D29 release is the
        // view's select-window hook, guarded to fire once).
        onOpen: async (threadId) => {
          if (LANE_ID_RE.test(threadId)) await lanes.openShell(threadId);
          else if (TERMINAL_ID_RE.test(threadId)) await terminals.open(threadId);
          else await threads.openThread(threadId);
        },
        log,
      }),
      { log },
    );

    let ready = false;
    // C4: never run behind `tailscale serve` / `funnel` pointed at our own port.
    if (env.CCX_TAILSCALE !== "off") {
      const served = servesDaemonPort(
        await tailscaleJsonRunner(config.tailscale.bin)(["serve", "status", "--json"]),
        opts.port ?? config.port,
      );
      if (served) {
        throw new CcxError(
          "internal",
          `refusing to start: ${served}, which would expose the daemon beyond this Mac (run \`tailscale serve reset\`)`,
        );
      }
    }
    const whois = new TailscaleWhois({
      run: tailscaleJsonRunner(config.tailscale.bin),
      clock,
      logins: config.tailscale.logins,
    });
    let currentToken = config.token;
    let serverRef: RunningServer | undefined;
    const listening = () =>
      (serverRef?.urls ?? []).map((u) => new URL(u).hostname).filter((h) => h !== "" && h !== undefined);
    const tsRun = tailscaleJsonRunner(config.tailscale.bin);
    const pairing = new PairingService({
      store,
      bus,
      clock,
      ids,
      token: () => currentToken,
      port: () => serverRef?.port ?? opts.port ?? config.port,
      reachability: () =>
        checkReachability({
          enabled: env.CCX_TAILSCALE !== "off",
          installed: findTailscale(config.tailscale.bin) !== undefined,
          run: tsRun,
          listening: listening(),
        }),
      name: macName(),
      ownAddresses: () => listening().filter((h) => h !== LOOPBACK_V4),
      peerInfo: async (ip) => peerDetails(await tsRun(["whois", "--json", ip])),
      allowLoopbackClaim: env.CCX_PAIRING_ALLOW_LOOPBACK === "1",
      onRevoke: (deviceId) => serverRef?.disconnectDevice(deviceId),
      audit,
    });
    cleanups.push(() => pairing.dispose());
    // tmux / claude / git as this daemon finds them (health: "Service running" vs "Ready to start Claude").
    const prerequisites = new PrerequisiteCache(
      () =>
        checkPrerequisites({
          path: env.PATH ?? "",
          claudeBin: config.claudeBin,
          home: env.HOME || homedir(),
          env,
          projects: () => store.listProjects().map((p) => p.repoPath),
          exec: defaultExec,
          now: () => clock.now(),
        }),
      log,
    );
    const agentsInfo = new AgentsInfo({
      prerequisites,
      codex: () => checkCodex({ path: env.PATH ?? "", codexBin: config.codexBin, env, exec: defaultExec }),
      log,
    });
    claudeVersion = () => prerequisites.get()?.claude.version;
    const handedOver = new Handoffs({
      store,
      bus,
      clock,
      threads,
      transcripts: tx.tailer,
      agents: agentsInfo,
      writing: (threadId) => hooks.liveReplies().find((r) => r.threadId === threadId)?.text,
      sessionEnded: (threadId, sessionId, at) => {
        activity?.handedOver(threadId);
        permissions.cancelForSession(sessionId, "session_ended");
        void interrupted(sessionId, at);
      },
      runsElsewhere: (sessionId) => elsewhere.pidsOf(sessionId).some(isAlive),
      audit,
      log,
    });
    handoffs = handedOver;
    cleanups.push(() => handedOver.close());
    // Live panes (each a pty of the Mac) for health, counted off the request path every 10 s.
    let shellCount: ShellCount | undefined;
    const countShells = async () => {
      const live = await tmuxFeed.livePanes().catch(() => undefined);
      if (live !== undefined) shellCount = { live, checkedAt: clock.now() };
    };
    void countShells();
    const shellTimer = setInterval(() => void countShells(), 10_000);
    (shellTimer as { unref?: () => void }).unref?.();
    cleanups.push(() => clearInterval(shellTimer));
    // Long operations (project removal) with receipts kept 24 h; what a previous run left running failed with it.
    const jobs = new JobService({ store, bus, clock, ids, log });
    jobs.recover();
    if (opts.prerequisites !== false) {
      prerequisites.start();
      cleanups.push(() => prerequisites.stop());
      agentsInfo.start();
      cleanups.push(() => agentsInfo.stop());
    }
    // Files for a paired Mac (its folder picker, Markdown reader, drops); uploads older than a week are removed.
    const remoteFiles = new RemoteFiles({
      home: env.HOME || homedir(),
      uploadsDir: join(config.home, "uploads"),
      clock,
    });
    const sweepUploads = () => void remoteFiles.sweep().catch((err: unknown) => log("upload sweep failed", err));
    sweepUploads();
    const uploadSweep = setInterval(sweepUploads, 6 * 60 * 60 * 1000);
    uploadSweep.unref?.();
    cleanups.push(() => clearInterval(uploadSweep));
    // It reads gigabytes the first time: a process of its own, behind what the user works with.
    let usageScan: Bun.Subprocess | undefined;
    cleanups.push(() => usageScan?.kill());
    const claudeHome = claudeConfigDir(env.HOME ?? homedir(), env);
    const codexHome = env.CODEX_HOME || join(env.HOME ?? homedir(), ".codex");
    const outerNames = [...SESSION_MARKERS, ...CODEX_MARKERS];
    const usage = new UsageService({
      home: config.home,
      homes: () => agentHomes(env.HOME ?? homedir(), { claude: claudeHome, codex: codexHome }),
      program: (agent) => whichIn(agent === "claude" ? config.claudeBin : config.codexBin, env.PATH ?? ""),
      env: () =>
        Object.fromEntries(
          Object.entries(env).filter(([name]) => !name.startsWith("CCX_") && !outerNames.includes(name)),
        ),
      scan: async (paths) => {
        const self = currentSource();
        const program = self.kind === "binary" ? [self.path] : [self.bun, self.entry];
        usageScan = Bun.spawn(["/usr/bin/nice", ...program, "usage-scan", JSON.stringify(paths)], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
        });
        const said = await new Response(usageScan.stderr as ReadableStream).text();
        if ((await usageScan.exited) !== 0) throw new Error(said.trim() || "the scan failed");
      },
      store,
      clock,
      log,
    });
    messages = new ThreadMessages({
      store,
      bus,
      threads,
      transcripts: tx.tailer,
      clock,
      home: config.home,
      audit,
      log,
    });
    cleanups.push(() => messages?.stop());
    server = startServer({
      hostnames: config.bindAddresses,
      port: opts.port ?? config.port,
      token: config.token,
      bus,
      threads,
      hooks,
      permissions,
      transcripts: tx.tailer,
      pty,
      lanes,
      terminals,
      changes,
      threadFolder: async (id) => {
        const thread = store.getThread(id);
        if (!thread) throw new CcxError("not_found", `thread ${id} not found`);
        return thread.tmuxPaneId ? (await tmux.panePaths()).get(thread.tmuxPaneId) || undefined : undefined;
      },
      messages,
      agents: agentsInfo,
      handoffs: handedOver,
      wall: new AgentWall({ store, audit }),
      models: new ModelList({ claudeBin: config.claudeBin, cwd: config.home, env, now: () => clock.now() }),
      takeover: (threadId, confirmed) => elsewhere.takeover(threadId, confirmed),
      ready: () => ready,
      // C15 on any remote listener, including one bound later by the C3 re-detection below.
      ...(env.CCX_TAILSCALE !== "off" ? { peerCheck: (ip: string) => whois.check(ip) } : {}),
      clock,
      version: DAEMON_VERSION,
      build: DAEMON_BUILD,
      capabilities: [...DAEMON_CAPABILITIES],
      folderAccess: { list: () => folderAccess.list(), refresh: () => folderAccess.refresh() },
      ...(fullDiskAccess ? { fullDiskAccess: () => fullDiskAccess.current() } : {}),
      pairing,
      claudeSettings,
      usage,
      outsideSessions: new OutsideSessions({ home: env.HOME || homedir(), ccxHome: config.home, env }),
      files: remoteFiles,
      history: new HistoryService({ store, tmux }),
      prerequisites,
      jobs,
      shells: () => shellCount,
      log,
    });
    serverRef = server;
    url = `http://${LOOPBACK_V4}:${server.port}`;

    // Time-boxed: a prompt left on screen leaves the folder `pending`, and its projects are skipped until answered.
    await folderAccess.start(fa.startupWaitMs ?? 2000);

    let recovery: RecoveryReport = { windowsRecreated: [], resumed: [], agentsInterrupted: 0, orphanWindows: [] };
    // Sessions whose transcript exists have messages (Thread.resumable); rows from before store v11 learn it here.
    backfillHasMessages(store, log);
    // The same reconciliation runs at start-up and when tmux is lost while the daemon runs (TmuxWatchdog).
    const reconcile = (o: { startup: boolean; eager?: (t: Thread) => boolean }) =>
      createRecovery({
        store,
        tmux,
        threads,
        bus,
        clock,
        log,
        launch,
        sessionExists,
        inHandoff: (threadId) => handedOver.busy(threadId),
        handoffArrived: (thread) => handoffArrived({ store, transcripts: tx.tailer }, thread),
        interruptAgents: (threadIds, at) =>
          threadIds.reduce((n, threadId) => n + tx.agents.interruptOpen({ threadId }, at).length, 0),
        // Hook connections of the previous run died with it: their records can never be answered.
        ...(o.startup ? { expirePermissions: () => permissions.abandonPending().length } : {}),
        ...(o.eager ? { eager: o.eager } : {}),
      }).reconcile();
    // Child terminals whose window was lost (recreated as fresh shells by the last recovery).
    let auxRecovered: RecoveryTerminal[] = [];
    const recoverTerminals = async () => {
      auxRecovered = await terminals.recover().catch((err) => {
        log("recovering child terminals failed", err);
        return [];
      });
    };
    const remember = (info: RecoveryInfo) => {
      const full = auxRecovered.length > 0 ? { ...info, terminals: auxRecovered } : info;
      auxRecovered = [];
      lastRecovery = full;
      bus.publish("recovery", { recovery: full });
    };
    // Resumed means verified: a live claude with the expected session in the tab (else: ready to resume).
    const verifyResumes = async (report: RecoveryReport): Promise<RecoveryReport> => {
      if (report.resumed.length === 0) return report;
      const checks = await Promise.all(
        report.resumed.map(async (id) => {
          const t = store.getThread(id);
          const sessionId = t?.pendingSessionId ?? (t?.resumable ? t.activeSessionId : undefined);
          if (!t || !sessionId) return [id, true] as const; // a new conversation: nothing to resume
          const ok = await threads
            .verifyResumed(id, sessionId, {
              ...(opts.resumeVerifyMs !== undefined ? { timeoutMs: opts.resumeVerifyMs } : {}),
            })
            .catch(() => false);
          return [id, ok] as const;
        }),
      );
      const failed = checks.filter(([, ok]) => !ok).map(([id]) => id);
      if (failed.length > 0) log(`recovery: ${failed.join(", ")} did not come back running; listed as ready to resume`);
      return {
        ...report,
        resumed: checks.filter(([, ok]) => ok).map(([id]) => id),
        ...(failed.length > 0 ? { resumeUnverified: failed } : {}),
      };
    };
    // Outside claude processes first: a session resumed in another terminal while the daemon was down is held,
    // never released (pinned) or started a second time by recovery.
    await elsewhere.scan();
    const beforeStartup = store.listThreads().filter((t) => !t.unmanaged && t.tmuxWindow);
    let reportStartup: (() => void) | undefined;
    try {
      recovery = await reconcile({ startup: true });
      await recoverTerminals();
      if (recovery.windowsRecreated.length > 0 || auxRecovered.length > 0) {
        const at = clock.now();
        const started = recovery;
        // Once serving (hooks answer again): which resumes came up for real, then the recovery event.
        reportStartup = () =>
          void verifyResumes(started)
            .then((r) => remember(summarizeRecovery("startup", at, beforeStartup, r, (id) => store.getThread(id))))
            .catch((err) => log("recovery report failed", err));
      }
    } catch (err) {
      // Keep serving (state is intact in SQLite); opening a thread retries its window.
      log("recovery failed", err);
    }
    ready = true;
    reportStartup?.();

    try {
      await tx.start();
    } catch (err) {
      log("transcript tailer failed to start; transcripts and agent inference are degraded", err);
    }
    const monitor = new PaneMonitor({
      store,
      tmux: tmuxFeed,
      threads,
      bus,
      clock,
      ...(opts.paneMonitorMs !== undefined ? { intervalMs: opts.paneMonitorMs } : {}),
      log,
    });
    monitor.start();
    cleanups.push(() => monitor.stop());
    if (opts.activityMs !== 0) {
      const act = new ActivityMonitor({
        store,
        tmux,
        bus,
        clock,
        onTurnOver: recheckTurn,
        ...(opts.activityMs !== undefined ? { intervalMs: opts.activityMs } : {}),
        log,
      });
      activity = act;
      act.start();
      cleanups.push(() => act.stop());
    }
    // needs_input that no hook ends (Esc on a dialog, an expired request): recomputed from the screen.
    if (opts.needsInputMs !== 0) {
      const needsInput = new NeedsInputWatcher({
        store,
        bus,
        threads,
        tmux,
        permissions,
        clock,
        ...(opts.needsInputMs !== undefined ? { intervalMs: opts.needsInputMs } : {}),
        log,
      });
      turnWatcher = needsInput;
      needsInput.start();
      cleanups.push(() => needsInput.stop());
    }
    messages.start();
    codex.start();
    handedOver.follow();
    lanes.start();
    terminals.start();
    branches.start();
    worktreeTracker.start();
    pullRequests?.start();
    elsewhere.start();
    // Terminal tabs titled after what runs in them until the user renames them.
    if (opts.titleMs !== 0) {
      const titles = new TitleMonitor({
        store,
        tmux: tmuxFeed,
        autoTitle: (id, title, source) => threads.autoTitle(id, title, source),
        ...(env.HOME ? { home: env.HOME } : {}),
        ...(opts.titleMs !== undefined ? { intervalMs: opts.titleMs } : {}),
        log,
      });
      titles.start();
      cleanups.push(() => titles.stop());
    }
    // tmux lost while the daemon runs: rebuild within ~2 s, resume what was pinned or working, say what stopped.
    if (opts.tmuxWatchMs !== 0) {
      const watchdog = new TmuxWatchdog({
        tmux: {
          serverPid: () => tmux.serverPid(),
          stillServing: (pid) => tmuxFeed.stillServing(pid),
        },
        store,
        clock,
        recover: async (eager) => {
          await elsewhere.scan();
          const report = await reconcile({ startup: false, eager });
          await recoverTerminals();
          return verifyResumes(report);
        },
        onRecovered: remember,
        ...(opts.tmuxWatchMs !== undefined ? { intervalMs: opts.tmuxWatchMs } : {}),
        log,
      });
      await watchdog.start();
      cleanups.push(() => watchdog.stop());
    }

    // C3: Tailscale connected after start-up, changed address, or went away → rebind the remote listener.
    const pollMs = opts.tailscalePollMs ?? 30_000;
    if (env.CCX_TAILSCALE !== "off" && pollMs > 0) {
      const srv = server;
      let busy = false;
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        resolveBindAddresses({ tailscale: true, cli: () => tailscaleFromCli(config.tailscale.bin), ...opts.bind })
          .then((addrs) => srv.setRemote(addrs.find((a) => a !== LOOPBACK_V4)))
          .catch((err) => log("tailscale re-detection failed", err))
          .finally(() => {
            busy = false;
          });
      }, pollMs);
      (timer as { unref?: () => void }).unref?.();
      cleanups.push(() => clearInterval(timer));
    }

    const running = server;
    let stopped = false;
    return {
      config,
      server: running,
      store,
      threads,
      permissions,
      hooks,
      transcripts: tx,
      lanes,
      terminals,
      elsewhere,
      pairing,
      activity,
      recovery,
      folderAccess,
      url,
      reloadToken() {
        const next = ensureToken(config.tokenPath);
        if (next === currentToken) return false;
        currentToken = next;
        running.setToken(next);
        audit.write({ kind: "token.rotated", actor: { credential: "local" } });
        log("token reloaded; open event streams and terminals were closed (4401)");
        return true;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        ready = false;
        await runCleanups(cleanups, log);
        await running.stop();
        store.close();
      },
    };
  } catch (err) {
    await runCleanups(cleanups, log);
    await server?.stop();
    store.close();
    throw err;
  }
}

/** The name people know this Mac by (System Settings › General › About), else the host name's first label. */
function macName(): string {
  if (process.platform === "darwin") {
    try {
      const r = Bun.spawnSync(["/usr/sbin/scutil", "--get", "ComputerName"], { stdout: "pipe", stderr: "ignore" });
      const name = r.stdout.toString().trim();
      if (r.exitCode === 0 && name) return name.slice(0, 100);
    } catch {
      // fall back to the host name
    }
  }
  return hostname().split(".")[0] || "Mac";
}

/** Mark sessions whose transcript file exists as having messages (Claude Code writes it on the first message). */
function backfillHasMessages(store: SqliteStore, log: (message: string, err?: unknown) => void): void {
  try {
    for (const s of store.listSessions()) {
      if (s.hasMessages || !s.transcriptPath || !folderGate().mayTouch(s.transcriptPath)) continue;
      if (existsSync(s.transcriptPath)) store.markSessionHasMessages(s.id);
    }
  } catch (err) {
    log("resumable sessions backfill failed", err);
  }
}

/** Login and node name of a peer from `tailscale whois --json` (best effort). */
function peerDetails(whois: unknown): { login?: string; node?: string } | undefined {
  if (typeof whois !== "object" || whois === null) return undefined;
  const w = whois as { UserProfile?: { LoginName?: unknown }; Node?: { ComputedName?: unknown; Name?: unknown } };
  const login = typeof w.UserProfile?.LoginName === "string" ? w.UserProfile.LoginName : undefined;
  const rawNode = w.Node?.ComputedName ?? w.Node?.Name;
  const node = typeof rawNode === "string" ? rawNode.replace(/\.$/, "").split(".")[0] : undefined;
  return { ...(login ? { login } : {}), ...(node ? { node } : {}) };
}

/** Last registered first; failures are logged, never thrown (shutdown must finish). */
async function runCleanups(
  cleanups: (() => Promise<void> | void)[],
  log: (message: string, err?: unknown) => void,
): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch (err) {
      log("shutdown step failed", err);
    }
  }
}
