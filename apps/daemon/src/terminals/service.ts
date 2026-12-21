/**
 * Child terminals (AuxTerminal, docs/api-changes-2026-12.md "Child terminals"): a thread's extra shells, shown in the
 * apps' bottom drawer.
 *
 * - Each is a tmux window of kind `aux` named by its id (`trm_…`) in session `ccx`, running the user's login shell
 *   (`$SHELL -l`) in the thread's folder or one of its lanes. Plain shell: no CCX_THREAD_ID, no claude shim, so a
 *   `claude` typed there is an ordinary outside session. Env: CCX_TERMINAL_ID only (like lane shells' CCX_LANE_ID).
 * - Rows live in the store; the windows in tmux. A window tmux lost (reboot, tmux killed) is recreated as a fresh
 *   shell by recover() (startup and the tmux watchdog), with `lastExit.reason: "recovery"`.
 * - The monitor pass (about every 3 s while any ccx window exists) records the foreground job (`command`, and the
 *   title until the user renames it), whether the shell ended (`exited`), and the TCP ports the processes of each
 *   child terminal and of each thread's main pane listen on (`ports`, Thread.ports). Changes publish events.
 * - Opening the PTY (WS /v1/terminals/:id/pty) restarts an ended shell first.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type {
  AuxTerminal,
  CreateTerminalRequest,
  DeleteTerminalPlan,
  DeleteTerminalResponse,
  Lane,
  LastExit,
  ListTerminalsResponse,
  RecoveryTerminal,
  Thread,
} from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import type { Clock, EventBus, IdProvider, Store, TerminalPatch, TmuxAdapter, TmuxWindowInfo } from "../interfaces";
import { isInside } from "../lanes/scan";
import { singleLine } from "../text";
import { foregroundInspector, type PaneInspector } from "../threads/foreground";
import { jobTitle } from "../threads/titles";
import { isThreadWindow } from "../tmux/adapter";
import { JobTitles } from "./job-title";
import {
  type ListenProbe,
  type ProcessTreeProbe,
  portSet,
  samePorts,
  systemListenProbe,
  systemProcessTree,
  userProcesses,
} from "./ports";

export const TERMINAL_ID_RE = /^trm_[0-9a-z]{26}$/;

export interface AuxTerminalsDeps {
  store: Store;
  bus: EventBus;
  ids: IdProvider;
  clock: Clock;
  tmux: Pick<TmuxAdapter, "ensureSession" | "newWindow" | "respawn" | "killWindow" | "listWindows">;
  /** The windows for the monitor pass (tmux/feed.ts); default: ask tmux. */
  windows?: () => Promise<TmuxWindowInfo[]>;
  /** ADR 0003 lanes (LaneTracker.get): `cwd: "lane_…"`. */
  lane?: (laneId: string) => Lane | undefined;
  /** Default: $SHELL, else /bin/zsh. */
  shell?: string;
  home?: string;
  paneInspector?: PaneInspector;
  processTree?: ProcessTreeProbe;
  listenPorts?: ListenProbe;
  /** Monitor pass interval. Default 3000 ms; 0 disables the timer (call check()). */
  intervalMs?: number;
  log?: (message: string, err?: unknown) => void;
}

/** How long a delete preview waits for fresh jobs and ports. */
const PLAN_REFRESH_MS = 3_000;

export class AuxTerminals {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  /** Automatic titles: short-lived jobs and the jobs of a loop do not retitle a terminal (job-title.ts). */
  private readonly jobTitles = new JobTitles();

  constructor(private readonly deps: AuxTerminalsDeps) {}

  // -- API --------------------------------------------------------------------------------------

  list(threadId: string): ListTerminalsResponse {
    this.requireThread(threadId);
    return { threadId, terminals: this.deps.store.listTerminals(threadId) };
  }

  async create(threadId: string, req: CreateTerminalRequest = {}): Promise<AuxTerminal> {
    const thread = this.requireThread(threadId);
    if (thread.unmanaged || !thread.tmuxWindow) {
      throw new CcxError("conflict", `thread ${threadId} runs outside ccx: it has no terminals`);
    }
    const { cwd, laneId } = await this.resolveCwd(thread, req.cwd);
    const title = req.title === undefined ? undefined : singleLine(req.title).slice(0, 200);
    if (req.title !== undefined && !title) throw new CcxError("bad_request", "title must not be empty");
    const terminal = this.deps.store.insertTerminal({
      id: this.deps.ids.newId("terminal"),
      threadId,
      title: title ?? basename(this.shell()),
      ...(title ? { userTitle: true } : {}),
      cwd,
      ...(laneId ? { laneId } : {}),
      ports: [],
      createdAt: this.deps.clock.now(),
    });
    try {
      await this.deps.tmux.ensureSession();
      await this.deps.tmux.newWindow(terminal.id, cwd, this.env(terminal), this.command(), { kind: "aux" });
    } catch (err) {
      this.deps.store.deleteTerminal(terminal.id);
      throw err;
    }
    this.deps.bus.publish("terminal.created", { terminal }, threadId);
    return terminal;
  }

  rename(id: string, raw: string): AuxTerminal {
    const before = this.require(id);
    const title = singleLine(raw).slice(0, 200);
    if (!title) throw new CcxError("bad_request", "title must not be empty");
    if (title === before.title && before.userTitle) return before;
    return this.update(before, { title, userTitle: true });
  }

  async delete(id: string): Promise<DeleteTerminalResponse> {
    const terminal = this.require(id);
    const stopped = await this.close(terminal);
    this.refreshThreadPorts(terminal.threadId);
    return { terminalId: id, threadId: terminal.threadId, stopped };
  }

  /** PTY: the tmux window of a terminal (its id); 404 for an unknown one. */
  windowOf(id: string): string {
    return this.require(id).id;
  }

  /** Before a PTY attaches: a missing window is recreated, an ended shell restarted. */
  async open(id: string): Promise<void> {
    const terminal = this.require(id);
    const win = await this.window(id);
    if (win && !win.paneDead) return;
    await folderGate().require(terminal.cwd);
    if (!win) {
      await this.deps.tmux.ensureSession();
      await this.deps.tmux.newWindow(id, this.startDir(terminal), this.env(terminal), this.command(), { kind: "aux" });
    } else {
      await this.deps.tmux.respawn(id, this.startDir(terminal), this.env(terminal), this.command());
    }
    this.update(terminal, { exited: false, command: null, ports: [] });
  }

  /**
   * Thread delete preview: what closing its terminals stops. Jobs and ports are read again first (a server that
   * started listening since the last pass must be named; QA 2026-12-15), bounded so a preview never hangs.
   */
  async plan(threadId: string): Promise<DeleteTerminalPlan[]> {
    if (this.deps.store.listTerminals(threadId).length === 0) return [];
    await this.freshPass(PLAN_REFRESH_MS);
    const terminals = this.deps.store.listTerminals(threadId);
    const windows = await this.windows();
    return terminals.map((t) => this.planOf(t, windows.get(t.id)));
  }

  /** Thread delete: kill every terminal window of the thread and forget them. */
  async closeForThread(threadId: string): Promise<DeleteTerminalPlan[]> {
    const out: DeleteTerminalPlan[] = [];
    for (const t of this.deps.store.listTerminals(threadId)) out.push(await this.close(t));
    return out;
  }

  /**
   * Recovery (startup, tmux lost): every terminal whose window is gone gets a fresh shell. Returns what stopped.
   * A folder the daemon may not touch yet (macOS privacy prompt) is skipped: opening the terminal retries.
   */
  async recover(): Promise<RecoveryTerminal[]> {
    const terminals = this.deps.store.listTerminals();
    if (terminals.length === 0) return [];
    await this.deps.tmux.ensureSession();
    const windows = await this.windows();
    const out: RecoveryTerminal[] = [];
    for (const t of terminals) {
      if (windows.has(t.id)) continue;
      if (!folderGate().mayTouch(t.cwd)) continue;
      try {
        await this.deps.tmux.newWindow(t.id, this.startDir(t), this.env(t), this.command(), { kind: "aux" });
      } catch (err) {
        this.deps.log?.(`recreating terminal ${t.id} failed`, err);
        continue;
      }
      const lastExit: LastExit = { what: "shell", reason: "recovery", at: this.deps.clock.now() };
      this.update(t, { exited: false, command: null, ports: [], lastExit });
      out.push({
        terminalId: t.id,
        threadId: t.threadId,
        title: t.title,
        ...(t.command ? { command: t.command } : {}),
      });
    }
    return out;
  }

  // -- monitor ----------------------------------------------------------------------------------

  start(): void {
    const every = this.deps.intervalMs ?? 3000;
    if (every <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.check(), every);
    (this.timer as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** A pass that starts now (after one in flight, which may have read the processes earlier), at most `ms`. */
  async freshPass(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    const run = (async () => {
      await this.running?.catch(() => undefined);
      await this.check();
    })();
    await Promise.race([run, late]);
    if (timer) clearTimeout(timer);
  }

  /** One monitor pass (coalesced while one runs). */
  check(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.pass()
      .catch((err) => this.deps.log?.("terminal monitor pass failed", err))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async pass(): Promise<void> {
    const terminals = this.deps.store.listTerminals();
    const threads = this.deps.store.listThreads().filter((t) => !t.unmanaged && t.tmuxWindow);
    const all = await (this.deps.windows ?? (() => this.deps.tmux.listWindows()))();
    if (all.length === 0 && terminals.length === 0 && !threads.some((t) => t.ports?.length)) return;
    const byName = new Map(all.map((w) => [w.name, w] as const));
    const auxWindows = new Map(all.filter((w) => w.ccxKind === "aux").map((w) => [w.name, w] as const));

    // Ports: every live pane's process tree without claude's own processes (its IDE / MCP listeners), one lsof for all.
    const live = (w: TmuxWindowInfo | undefined) => (w && !w.paneDead && w.panePid !== undefined ? w : undefined);
    const roots = new Map<string, number>(); // window name → pane pid
    for (const t of terminals) {
      const w = live(auxWindows.get(t.id));
      if (w) roots.set(t.id, w.panePid as number);
    }
    for (const t of threads) {
      const w = byName.get(t.tmuxWindow);
      if (w && isThreadWindow(w) && live(w)) roots.set(t.tmuxWindow, w.panePid as number);
    }
    const portsOf = new Map<string, number[]>();
    if (roots.size > 0) {
      const tree = await (this.deps.processTree ?? systemProcessTree)();
      const pidsOf = new Map([...roots].map(([name, pid]) => [name, tree ? userProcesses(tree, pid) : []] as const));
      const listening = await (this.deps.listenPorts ?? systemListenProbe)([...new Set([...pidsOf.values()].flat())]);
      for (const [name, pids] of pidsOf) portsOf.set(name, portSet(pids.map((p) => listening.get(p) ?? [])));
    }

    const inspect = this.deps.paneInspector ?? foregroundInspector;
    this.jobTitles.retain(terminals.map((t) => t.id));
    for (const t of terminals) {
      const current = this.deps.store.getTerminal(t.id);
      if (!current) continue; // closed meanwhile
      const w = auxWindows.get(t.id);
      if (!w || w.paneDead) {
        if (current.exited) continue;
        const lastExit: LastExit = {
          what: "shell",
          ...(w?.paneDeadStatus !== undefined ? { code: w.paneDeadStatus } : {}),
          at: this.deps.clock.now(),
        };
        this.update(current, { exited: true, command: null, ports: [], lastExit });
        continue;
      }
      const patch: TerminalPatch = {};
      if (current.exited) patch.exited = false;
      const ports = portsOf.get(t.id) ?? [];
      if (!samePorts(ports, current.ports)) patch.ports = ports;
      const snap = w.panePid === undefined ? undefined : await inspect(w.panePid).catch(() => undefined);
      if (snap) {
        const job = jobTitle(snap, current.cwd, this.deps.home);
        const atPrompt = snap.leader.tpgid === snap.leader.pgid;
        const command = job && !atPrompt ? job.title : undefined;
        if ((command ?? null) !== (current.command ?? null)) patch.command = command ?? null;
        const title =
          job && !current.userTitle
            ? this.jobTitles.observe(t.id, { atPrompt, title: job.title, pgid: snap.leader.tpgid })
            : undefined;
        if (title !== undefined && title !== current.title) patch.title = title;
      }
      if (Object.keys(patch).length > 0) this.update(current, patch);
    }

    // Thread.ports (written nowhere else): its main pane's ports plus its terminals'.
    const mine = Map.groupBy(this.deps.store.listTerminals(), (a) => a.threadId);
    for (const t of threads) {
      const own = portsOf.get(t.tmuxWindow) ?? [];
      const ports = portSet([own, ...(mine.get(t.id) ?? []).map((a) => a.ports)]);
      if (!samePorts(t.ports, ports)) this.setThreadPorts(t.id, ports);
    }
  }

  // -- helpers ----------------------------------------------------------------------------------

  private update(before: AuxTerminal, patch: TerminalPatch): AuxTerminal {
    const terminal = this.deps.store.updateTerminal(before.id, patch);
    this.deps.bus.publish("terminal.updated", { terminal }, terminal.threadId);
    return terminal;
  }

  private async close(terminal: AuxTerminal): Promise<DeleteTerminalPlan> {
    const win = await this.window(terminal.id);
    const plan = this.planOf(terminal, win);
    if (win) await this.deps.tmux.killWindow(terminal.id).catch((err) => this.deps.log?.("kill terminal", err));
    this.deps.store.deleteTerminal(terminal.id);
    this.deps.bus.publish(
      "terminal.deleted",
      { terminalId: terminal.id, threadId: terminal.threadId },
      terminal.threadId,
    );
    return plan;
  }

  private planOf(t: AuxTerminal, win: TmuxWindowInfo | undefined): DeleteTerminalPlan {
    const running = win !== undefined && !win.paneDead;
    return {
      terminalId: t.id,
      title: t.title,
      running,
      ...(running && t.command ? { command: t.command } : {}),
      ports: running ? t.ports : [],
    };
  }

  /** Thread.ports may have lost a terminal's share: recompute now rather than at the next pass. */
  private refreshThreadPorts(threadId: string): void {
    if (this.deps.store.getThread(threadId)?.ports?.length) void this.check();
  }

  private setThreadPorts(threadId: string, ports: number[]): void {
    const thread = this.deps.store.getThread(threadId);
    if (!thread || samePorts(thread.ports, ports)) return;
    const updated = this.deps.store.updateThread(threadId, { ports: ports.length > 0 ? ports : null });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
  }

  private async window(id: string): Promise<TmuxWindowInfo | undefined> {
    return (await this.windows()).get(id);
  }

  private async windows(): Promise<Map<string, TmuxWindowInfo>> {
    const all = await this.deps.tmux.listWindows().catch(() => []);
    return new Map(all.filter((w) => w.ccxKind === "aux").map((w) => [w.name, w] as const));
  }

  /** `cwd` of a new terminal: the thread's folder, a lane of its project, or a folder inside the thread's folder. */
  private async resolveCwd(thread: Thread, raw: string | undefined): Promise<{ cwd: string; laneId?: string }> {
    const home = thread.cwd || thread.worktreePath;
    if (!home) throw new CcxError("conflict", `thread ${thread.id} has no folder`);
    if (raw === undefined || raw === "") {
      await folderGate().require(home);
      return { cwd: home };
    }
    if (raw.startsWith("lane_")) {
      const lane = this.deps.lane?.(raw);
      if (!lane || lane.projectId !== thread.projectId) {
        throw new CcxError("bad_request", `lane ${raw} is not a lane of this thread's project`);
      }
      await folderGate().require(lane.worktreePath);
      return { cwd: lane.worktreePath, laneId: lane.id };
    }
    if (!isAbsolute(raw)) throw new CcxError("bad_request", "cwd must be a lane id or an absolute folder");
    await folderGate().require(raw);
    if (!existsSync(raw) || !statSync(raw).isDirectory()) throw new CcxError("bad_request", `${raw} is not a folder`);
    const real = realpathSync(raw);
    const roots = [home, thread.worktreePath].filter((p): p is string => !!p).map((p) => safeRealpath(p));
    if (!roots.some((r) => isInside(real, r))) {
      throw new CcxError("bad_request", `${raw} is not inside the thread's folder`);
    }
    return { cwd: real };
  }

  /** A folder that disappeared since (a removed lane): the thread's folder, else the user's home. */
  private startDir(t: AuxTerminal): string {
    if (existsSync(t.cwd)) return t.cwd;
    const thread = this.deps.store.getThread(t.threadId);
    const home = thread?.cwd || thread?.worktreePath;
    return home && existsSync(home) ? home : (this.deps.home ?? process.env.HOME ?? "/");
  }

  private env(t: AuxTerminal): Record<string, string> {
    return { CCX_TERMINAL_ID: t.id };
  }

  private command(): string[] {
    return [this.shell(), "-l"];
  }

  private shell(): string {
    const candidates = [this.deps.shell, process.env.SHELL, "/bin/zsh", "/bin/sh"];
    for (const c of candidates) if (c?.startsWith("/") && !c.includes("=")) return c;
    return "/bin/sh";
  }

  private require(id: string): AuxTerminal {
    const t = this.deps.store.getTerminal(id);
    if (!t) throw new CcxError("not_found", `terminal ${id} not found`);
    return t;
  }

  private requireThread(id: string): Thread {
    const t = this.deps.store.getThread(id);
    if (!t) throw new CcxError("not_found", `thread ${id} not found`);
    return t;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
