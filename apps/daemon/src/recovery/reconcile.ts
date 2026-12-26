import type { LastExit, Thread, ThreadStatus } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import { recoverHandoff } from "../handoff/recover";
import type {
  Clock,
  EventBus,
  LaunchMode,
  Recovery,
  RecoveryReport,
  Store,
  ThreadService,
  TmuxAdapter,
  TmuxServer,
  TmuxWindowInfo,
} from "../interfaces";
import { type PaneInspector, systemPaneInspector, terminalClaudes } from "../threads/foreground";
import { codexLaunchMode, forkSourceSession, historyRemoved, type LaunchContext, threadCwd } from "../threads/launch";
import { claudeGone, paneExit } from "../threads/monitor";
import { buildThreadLaunch } from "../threads/terminal";
import { isThreadWindow } from "../tmux/adapter";
import { type Releasable, StaggeredReleaser } from "../tmux/release";

/** Live claude processes (D11 `claude agents --json --all`): only the pids are used. */
export interface LiveClaude {
  pid: number;
}

export interface RecoveryDeps {
  store: Store;
  /** A TmuxServer enables the D29 lazy path (with `launch`); a plain TmuxAdapter only the legacy one. */
  tmux: TmuxAdapter;
  threads: Pick<ThreadService, "setStatus" | "openThread"> & {
    /** Legacy path: recreate a missing window as an inert dormant window. */
    recreateDormant?(thread: Thread): Promise<void>;
    /** Tells ThreadService that the window does not run claude yet (its isRunning check). */
    markDormant?(threadId: string): void;
  };
  bus: EventBus;
  clock: Clock;
  log?: (message: string, err?: unknown) => void;
  /**
   * D29: what a lazy placeholder execs once released. Required for the lazy path; without it recovery
   * falls back to the legacy inert dormant windows (ThreadService.recreateDormant).
   */
  launch?: LaunchContext | (() => LaunchContext);
  /** D27/D28: shell command for the global pane-died hook (see TmuxServerConfig). Default: no hook. */
  paneDiedCommand?: string;
  /** D4.5: whether a session's transcript exists (TranscriptTailer.locate). Without it, files are assumed present. */
  sessionExists?: (sessionId: string) => Promise<boolean>;
  /**
   * D21 hand-off to the agents module (AgentTracker.interruptOpen): open agents of threads whose claude is not
   * running become `interrupted`; returns how many. Default: Store.markRunningAgentsInterrupted + agent.ended.
   */
  interruptAgents?: (threadIds: readonly string[], at: number) => number;
  /** Permission records left `pending` by the previous daemon run → expired; returns how many. */
  expirePermissions?: (at: number) => number;
  /** D11 cross-check: claude processes alive right now. A live pane whose pid is not listed runs no claude. */
  liveClaude?: () => Promise<readonly LiveClaude[]>;
  /** Threads that change hands right now (handoff/service.ts): left alone. */
  inHandoff?: (threadId: string) => boolean;
  /** Whether the agent that took a thread over has the text (handoff/service.ts handoffArrived). */
  handoffArrived?: (thread: Thread) => Promise<boolean>;
  /** Releases pinned placeholders one at a time (default: StaggeredReleaser over tmux, staggerMs apart). */
  releaser?: Releasable;
  /** Default 1000 ms between pinned claude starts. */
  staggerMs?: number;
  /** Terminal threads: the processes on a pane's terminal (threads/foreground.ts; default ps). */
  paneInspector?: PaneInspector;
  /**
   * Threads to start right away besides pinned ones (tmux lost while the daemon runs: the sessions that were working
   * resume at once, one at a time). Called with the thread as it was before recovery changed it.
   */
  eager?: (thread: Thread) => boolean;
}

function isTmuxServer(tmux: TmuxAdapter): tmux is TmuxServer {
  const t = tmux as Partial<TmuxServer>;
  return typeof t.newLazyWindow === "function" && typeof t.release === "function";
}

/** `lazy` is reported by CliTmuxServer.listWindows (CcxTmuxWindowInfo); absent → not lazy. */
function isLazy(win: TmuxWindowInfo): boolean {
  return (win as TmuxWindowInfo & { lazy?: boolean }).lazy === true;
}

/**
 * Start-up reconciliation of SQLite with live tmux (SPEC §4.6, D29). See Recovery in interfaces.ts.
 *
 * Lazy path (TmuxServer + launch):
 * 1. ensure the `-L ccx` server and session; configure options and the release / pane-died hooks (D27, D29.5);
 * 2. every managed thread without a window gets a `ccx-lazy` placeholder (status `dormant`, window/pane ids
 *    stored). Its launch resumes `activeSessionId`; a fork whose file never appeared re-runs
 *    `--resume <parent> --fork-session --session-id <same id>` (D4.5, D29.7);
 * 3. existing windows: lazy → `dormant`, dead pane → `exited` (+ exit code), ids refreshed. `done` is kept;
 * 4. threads whose claude is not running get their open agents interrupted (D21) via `interruptAgents`;
 * 5. pending permissions of the previous run expire (`expirePermissions`);
 * 6. pinned threads are released one by one, `staggerMs` apart: never N claude at once.
 * ccx thread windows without a thread are reported, never killed; windows ccx did not create (a user's shell in
 * session `ccx`) and lane shells are ignored altogether. Nothing here starts claude for an unpinned thread.
 */
export function createRecovery(deps: RecoveryDeps): Recovery {
  return {
    async reconcile(): Promise<RecoveryReport> {
      const { tmux } = deps;
      if (deps.launch && isTmuxServer(tmux)) return reconcileLazy(deps, tmux, deps.launch);
      return reconcileLegacy(deps);
    },
  };
}

async function reconcileLazy(
  deps: RecoveryDeps,
  tmux: TmuxServer,
  launch: LaunchContext | (() => LaunchContext),
): Promise<RecoveryReport> {
  const report: RecoveryReport = {
    windowsRecreated: [],
    resumed: [],
    agentsInterrupted: 0,
    orphanWindows: [],
    pendingForks: [],
  };
  const log = deps.log ?? (() => {});
  const ctx = () => (typeof launch === "function" ? launch() : launch);
  const threads = deps.store.listThreads().filter((t) => !t.unmanaged);
  const known = new Set(threads.map((t) => t.tmuxWindow));

  await tmux.ensureSession();
  await tmux.configureServer({ paneDiedCommand: deps.paneDiedCommand ?? "" });
  const windows = (await tmux.listWindows()).filter(isThreadWindow);
  const live = new Map(windows.map((w) => [w.name, w]));
  for (const w of windows) if (!known.has(w.name)) report.orphanWindows.push(w.name);

  const claudePids = await liveClaudePids(deps, log);
  const notRunning: string[] = [];
  const lazy = new Set<string>();

  for (const found of threads) {
    if (deps.inHandoff?.(found.id)) continue;
    const win = live.get(found.tmuxWindow);
    let thread = found;
    try {
      if (found.handoff?.state === "starting") {
        thread = (await undoHandoff(deps, ctx().home, found, win)) ?? found;
        if (win && isLazy(win) && !thread.openElsewhere) await tmux.setHold?.(thread.tmuxWindow, false);
      }
      if (win) {
        refreshIds(deps, thread, win);
        if (isLazy(win)) {
          if (thread.openElsewhere) await tmux.setHold?.(thread.tmuxWindow, true);
          lazy.add(thread.id);
          notRunning.push(thread.id);
          deps.threads.markDormant?.(thread.id);
          setStatus(deps, thread, "dormant");
        } else if (win.paneDead) {
          notRunning.push(thread.id);
          // Before the status: it tells whether claude crashed (Thread.unread).
          if (!thread.lastExit) {
            const lastExit = paneExit(thread, win.paneDeadStatus, deps.clock.now(), win.paneDeadSignal);
            updateThread(deps, thread.id, { lastExit });
          }
          if (thread.status !== "done") {
            setStatus(deps, thread, "exited", win.paneDeadStatus);
          }
        } else if (thread.kind === "terminal" && thread.claudeRunning && win.panePid !== undefined) {
          // A terminal's claude that died with the old daemon (or crashed: no SessionEnd) leaves the flag set; the
          // shell prompt must not be mistaken for claude's. Cleared only when no claude is on the pane's terminal at
          // all (a suspended one is alive; an inspection that fails proves nothing). Prompts re-check anyway.
          const snap = await (deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined);
          if (snap && terminalClaudes(snap).length === 0) claudeGone(deps, thread.id);
        } else if (
          thread.kind !== "terminal" &&
          claudePids &&
          win.panePid !== undefined &&
          !claudePids.has(win.panePid)
        ) {
          // D11: the pane is alive but claude is not (e.g. a legacy dormant window, or a shell).
          notRunning.push(thread.id);
          if (win.legacyDormant) deps.threads.markDormant?.(thread.id);
        }
        continue;
      }
      // A macOS privacy folder not (yet) accessible: no window there now (tmux would start in a folder it cannot
      // read). The thread keeps its folder and session in the store and stays dormant; opening it later (once
      // access is granted) starts it, or answers 503 naming the folder to allow.
      if (!folderGate().mayTouch(threadCwd(thread))) {
        report.deferred = [...(report.deferred ?? []), thread.id];
        notRunning.push(thread.id);
        deps.threads.markDormant?.(thread.id);
        setStatus(deps, thread, "dormant");
        log(`recovery: ${thread.id} waits for access to its folder`);
        continue;
      }
      const mode = await launchMode(deps, thread, report);
      // Its claude had no message yet: nothing to resume, the tab starts as a shell.
      if (thread.kind === "terminal" && thread.claudeRunning && mode.kind !== "resume") claudeGone(deps, thread.id);
      const spec = buildThreadLaunch(ctx(), thread, mode, undefined, { recovering: true });
      const ref = await tmux.newLazyWindow({ name: thread.tmuxWindow, cwd: spec.cwd, launch: spec });
      // Open in another terminal (last known): hold the placeholder until take over or the next scan frees it.
      if (thread.openElsewhere) await tmux.setHold?.(thread.tmuxWindow, true);
      report.windowsRecreated.push(thread.id);
      lazy.add(thread.id);
      notRunning.push(thread.id);
      deps.threads.markDormant?.(thread.id);
      updateThread(deps, thread.id, { tmuxWindowId: ref.windowId, tmuxPaneId: ref.paneId });
      setStatus(deps, deps.store.getThread(thread.id) ?? thread, "dormant");
    } catch (err) {
      log(`recovery: could not restore the window of ${thread.id}`, err);
      if (!win) {
        // No window and none made: claude is not running there.
        notRunning.push(thread.id);
        setStatus(deps, deps.store.getThread(thread.id) ?? thread, "dormant");
      }
    }
  }

  report.agentsInterrupted = interrupt(deps, notRunning);
  if (deps.expirePermissions) report.permissionsExpired = deps.expirePermissions(deps.clock.now());

  const releaser = deps.releaser ?? new StaggeredReleaser(tmux, deps.staggerMs ?? 1000);
  for (const thread of threads) {
    // Never start a second writer of a session that runs in another terminal.
    const wanted = thread.pinned || deps.eager?.(thread) === true;
    if (!wanted || !lazy.has(thread.id) || thread.openElsewhere) continue;
    try {
      if ((await releaser.release(thread.tmuxWindow)) === false) continue;
      report.resumed.push(thread.id);
      const now = deps.store.getThread(thread.id);
      if (now?.status === "dormant") deps.threads.setStatus(thread.id, "idle");
    } catch (err) {
      log(`recovery: could not release pinned thread ${thread.id}`, err);
    }
  }
  return report;
}

async function undoHandoff(
  deps: RecoveryDeps,
  ccxHome: string,
  thread: Thread,
  win: TmuxWindowInfo | undefined,
): Promise<Thread | undefined> {
  const runs = win !== undefined && !win.paneDead && !isLazy(win);
  const arrived = async () => (await deps.handoffArrived?.(thread).catch(() => false)) ?? false;
  const undone = await recoverHandoff({ store: deps.store, ccxHome }, thread, runs, arrived);
  if (undone) deps.bus.publish("thread.updated", { thread: undone }, thread.id);
  return undone;
}

/** D1 / D4.5 / D29.7: what the placeholder of `thread` execs once released. */
async function launchMode(deps: RecoveryDeps, thread: Thread, report: RecoveryReport): Promise<LaunchMode> {
  const exists = deps.sessionExists;
  if (thread.agent) return codexLaunchMode(thread, exists ?? (async () => true));
  const forkSource = () => forkSourceSession(deps.store, thread, thread.pendingSessionId ?? thread.activeSessionId);
  const pending = thread.pendingSessionId;
  if (pending && (!exists || !(await exists(pending)))) {
    const source = forkSource();
    // Never substitute another conversation: without its source the fork waits (open says why).
    if (!source || source === pending) {
      throw new CcxError("conflict", `fork ${thread.id}: the session it was forked from is unknown`);
    }
    report.pendingForks?.push(thread.id);
    return { kind: "fork", sessionId: source, newSessionId: pending };
  }
  const active = thread.activeSessionId;
  if (!active) return { kind: "new" };
  // One that was handed over was forked from a session of the other agent, or long ago.
  if (exists && thread.kind === "fork" && !thread.handoff && !(await exists(active))) {
    // A confirmed fork that never had a first turn has no file: `--resume <id>` would fail (D4.5).
    const source = forkSource();
    if (source && source !== active) {
      report.pendingForks?.push(thread.id);
      return { kind: "fork", sessionId: source, newSessionId: active };
    }
  }
  // Claude Code writes the file with the first message: before that there is nothing to resume, and it would fail.
  if (exists && !(await exists(active).catch(() => true))) {
    historyRemoved(deps, thread);
    return { kind: "new" };
  }
  return { kind: "resume", sessionId: active };
}

async function liveClaudePids(
  deps: RecoveryDeps,
  log: (message: string, err?: unknown) => void,
): Promise<Set<number> | undefined> {
  if (!deps.liveClaude) return undefined;
  try {
    return new Set((await deps.liveClaude()).map((c) => c.pid));
  } catch (err) {
    log("recovery: live claude cross-check failed (D11); skipped", err);
    return undefined;
  }
}

function refreshIds(deps: RecoveryDeps, thread: Thread, win: TmuxWindowInfo): void {
  const patch: { tmuxWindowId?: string; tmuxPaneId?: string } = {};
  if (win.windowId && win.windowId !== thread.tmuxWindowId) patch.tmuxWindowId = win.windowId;
  if (win.paneId && win.paneId !== thread.tmuxPaneId) patch.tmuxPaneId = win.paneId;
  if (Object.keys(patch).length) updateThread(deps, thread.id, patch);
}

function updateThread(
  deps: RecoveryDeps,
  threadId: string,
  patch: {
    tmuxWindowId?: string;
    tmuxPaneId?: string;
    exitCode?: number | null;
    claudeRunning?: boolean;
    lastExit?: LastExit | null;
  },
): void {
  const thread = deps.store.updateThread(threadId, patch);
  deps.bus.publish("thread.updated", { thread }, thread.id);
}

function setStatus(deps: RecoveryDeps, thread: Thread, status: ThreadStatus, exitCode?: number): void {
  if (thread.status === "done") return; // Q8: user-set, kept until the user clears it
  if (status === "exited" && exitCode !== undefined && thread.exitCode !== exitCode) {
    updateThread(deps, thread.id, { exitCode });
  }
  if (thread.status !== status) deps.threads.setStatus(thread.id, status);
}

/** D21: open agents of threads whose claude died with its process / window. */
function interrupt(deps: RecoveryDeps, threadIds: readonly string[]): number {
  if (threadIds.length === 0) return 0;
  const at = deps.clock.now();
  if (deps.interruptAgents) return deps.interruptAgents(threadIds, at);
  let n = 0;
  for (const threadId of threadIds) {
    for (const agent of deps.store.markRunningAgentsInterrupted(at, { threadId })) {
      deps.bus.publish("agent.ended", { agent }, agent.threadId);
      n++;
    }
  }
  return n;
}

/**
 * Legacy path (no LaunchContext / plain TmuxAdapter): every thread without a window gets an inert dormant
 * window via ThreadService.recreateDormant; pinned threads are opened (one at a time); working/needs_input of
 * recreated threads → idle; their running agents → interrupted; windows without a thread are reported.
 */
async function reconcileLegacy(deps: RecoveryDeps): Promise<RecoveryReport> {
  const report: RecoveryReport = { windowsRecreated: [], resumed: [], agentsInterrupted: 0, orphanWindows: [] };
  const threads = deps.store.listThreads().filter((t) => !t.unmanaged);
  const ids = new Set(threads.map((t) => t.tmuxWindow));
  const recreated = new Set<string>();

  await deps.tmux.ensureSession();
  const windows = (await deps.tmux.listWindows()).filter(isThreadWindow);
  const live = new Map(windows.map((w) => [w.name, w]));
  for (const w of windows) if (!ids.has(w.name)) report.orphanWindows.push(w.name);

  for (const thread of threads) {
    const win = live.get(thread.tmuxWindow);
    if (win) {
      if (win.legacyDormant && thread.kind !== "terminal") deps.threads.markDormant?.(thread.id);
      continue;
    }
    if (!deps.threads.recreateDormant) {
      deps.log?.(`recovery: no way to recreate the window of ${thread.id} (no launch context)`);
      continue;
    }
    try {
      await deps.threads.recreateDormant(thread);
      report.windowsRecreated.push(thread.id);
      recreated.add(thread.id);
    } catch (err) {
      deps.log?.(`recovery: could not recreate window for ${thread.id}`, err);
    }
  }

  for (const thread of threads) {
    if (!recreated.has(thread.id)) continue;
    if (thread.status === "working" || thread.status === "needs_input") deps.threads.setStatus(thread.id, "idle");
    if (!thread.pinned) continue;
    try {
      await deps.threads.openThread(thread.id);
      report.resumed.push(thread.id);
    } catch (err) {
      deps.log?.(`recovery: could not resume pinned thread ${thread.id}`, err);
    }
  }

  // Only agents whose claude died with its window; a daemon-only restart leaves them running.
  const endedAt = deps.clock.now();
  for (const agent of deps.store.listAgents({ status: ["running"] })) {
    if (!recreated.has(agent.threadId)) continue;
    const ended = deps.store.updateAgent(agent.id, { status: "interrupted", endedAt });
    deps.bus.publish("agent.ended", { agent: ended }, ended.threadId);
    report.agentsInterrupted++;
  }
  return report;
}
