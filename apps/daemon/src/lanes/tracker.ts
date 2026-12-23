/**
 * LaneTracker (ADR 0003): observes the git worktrees ("lanes") claude sessions create inside workspace projects.
 * ccx never creates, removes or prunes a lane; it lists them, attributes them to a thread, opens a shell in one on
 * request, and warns when two live threads touch the same one.
 *
 * - Scans: every `intervalMs` (default 30 s), and debounced (`debounceMs`, default 300 ms) after a Bash hook whose
 *   command contains "worktree" (hooks call observeHook).
 * - Attribution (sticky, persisted through Store lane owners): a lane first seen in a scan that follows a thread's
 *   `worktree` command belongs to that thread (if several threads ran one recently, the one whose command names the
 *   lane's path or branch, else the latest); else a lane containing a thread's hook `cwd` belongs to that thread;
 *   else it stays unattributed.
 * - Touches: owner, hook `cwd` inside the lane, a Bash command naming the lane path. Two or more live threads
 *   (working / needs_input / idle) touching one lane → one `lane.conflict` per set of threads.
 */
import { realpathSync } from "node:fs";
import type { Lane, Project, ThreadStatus } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import type { Clock, EventBus, Store, TmuxAdapter, Unsubscribe, WorktreeManager } from "../interfaces";
import { isInside, LANE_ID_RE, listChildRepos, type ScannedLane, scanWorkspace } from "./scan";

/**
 * How long a `worktree` command makes its thread the owner of lanes that appear next. The PostToolUse hook scans
 * within ~300 ms, so this only has to cover a slow hook or a periodic scan racing it.
 */
const TRIGGER_WINDOW_MS = 15_000;
const LIVE: ReadonlySet<ThreadStatus> = new Set(["working", "needs_input", "idle"]);

export interface LaneTrackerDeps {
  store: Pick<
    Store,
    "listProjects" | "getProject" | "getThread" | "setLaneOwner" | "listLaneOwners" | "deleteLaneOwner"
  >;
  git: Pick<WorktreeManager, "list" | "isDirty">;
  bus: Pick<EventBus, "publish" | "subscribe">;
  clock: Clock;
  /** Lane shell windows (openShell). Absent → openShell throws. */
  tmux?: Pick<TmuxAdapter, "ensureSession" | "newWindow" | "listWindows" | "respawn"> &
    Partial<Pick<TmuxAdapter, "killWindow">>;
  /** Shell for lane windows; default $SHELL, else /bin/zsh, else /bin/sh. */
  shell?: string;
  /** Periodic scan; default 30000 ms; 0 disables the timer. */
  intervalMs?: number;
  /** Delay of a hook-triggered scan; default 300 ms. */
  debounceMs?: number;
  /** `git status` per lane for `dirty` (default true). */
  withDirty?: boolean;
  log?: (message: string, err?: unknown) => void;
}

interface Trigger {
  threadId: string;
  command: string;
  at: number;
}

/** Hook payload fields the tracker reads (all optional; read defensively). */
export interface LaneHookInput {
  threadId: string;
  projectId: string;
  event: string;
  cwd?: string;
  toolName?: string;
  command?: string;
}

export class LaneTracker {
  private readonly repos = new Map<string, string[]>();
  /** Lanes by id, in discovery order. */
  private readonly lanes = new Map<string, Lane>();
  /** laneId → threadIds that touched it, in first-touch order. */
  private readonly touches = new Map<string, string[]>();
  /** Conflict sets already announced (`laneId|t1,t2`). */
  private readonly announced = new Set<string>();
  /** projectId → recent `worktree` commands. */
  private readonly triggers = new Map<string, Trigger[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private unsubscribe: Unsubscribe | undefined;
  private stopped = false;

  constructor(private readonly deps: LaneTrackerDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.bus.subscribe((e) => {
      if (e.type === "thread.deleted") this.threadDeleted(e.payload.threadId);
      else if (e.type === "project.deleted") void this.projectDeleted(e.payload.projectId);
    });
    const every = this.deps.intervalMs ?? 30_000;
    if (every > 0 && !this.timer) {
      this.timer = setInterval(() => void this.scan(), every);
      this.timer.unref?.();
    }
    void this.scan();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = undefined;
    this.debounce = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Workspace project → its child repos as of the last scan (Project.childRepos). */
  childRepos(projectId: string): string[] | undefined {
    return this.repos.get(projectId);
  }

  /** Lanes, optionally filtered (GET /v1/lanes, snapshots). */
  list(filter: { threadId?: string; projectId?: string } = {}): Lane[] {
    return [...this.lanes.values()].filter(
      (l) =>
        (filter.threadId === undefined || l.threadId === filter.threadId) &&
        (filter.projectId === undefined || l.projectId === filter.projectId),
    );
  }

  get(laneId: string): Lane | undefined {
    return this.lanes.get(laneId);
  }

  /**
   * One scan of every workspace project (serialised: a scan requested while one runs runs once more afterwards).
   * Never throws.
   */
  scan(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.scanOnce();
        } catch (err) {
          this.deps.log?.("lanes: scan failed", err);
        }
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Called by hook ingest for every hook of a managed thread (cheap; schedules a scan when needed). */
  observeHook(input: LaneHookInput): void {
    const project = this.deps.store.getProject(input.projectId);
    if (project?.kind !== "workspace" || project.home) return;
    const now = this.deps.clock.now();
    const cwd = input.cwd ? canonical(input.cwd) : undefined;
    if (cwd) {
      for (const lane of this.lanes.values()) {
        if (lane.projectId !== project.id || !isInside(cwd, lane.worktreePath)) continue;
        if (!lane.threadId) this.attribute(lane, input.threadId);
        this.touch(lane, input.threadId);
      }
    }
    if (input.toolName !== "Bash" || !input.command) return;
    for (const lane of this.lanes.values()) {
      if (lane.projectId === project.id && input.command.includes(lane.worktreePath)) this.touch(lane, input.threadId);
    }
    if (!/worktree/i.test(input.command)) return;
    const recent = (this.triggers.get(project.id) ?? []).filter((t) => now - t.at < TRIGGER_WINDOW_MS);
    recent.push({ threadId: input.threadId, command: input.command, at: now });
    this.triggers.set(project.id, recent.slice(-16));
    if (input.event === "PostToolUse") this.scheduleScan();
  }

  /**
   * Ensures a shell window (the user's shell, not claude) in the lane's worktree, named by the lane id, in session
   * `ccx`. A dead shell (the user typed `exit`) is restarted. Returns whether a window was created.
   */
  async openShell(laneId: string): Promise<{ lane: Lane; created: boolean }> {
    if (!LANE_ID_RE.test(laneId)) throw new CcxError("bad_request", `invalid lane id "${laneId}"`);
    const tmux = this.deps.tmux;
    if (!tmux) throw new CcxError("internal", "lane shells are not available");
    let lane = this.lanes.get(laneId);
    if (!lane) {
      await this.scan();
      lane = this.lanes.get(laneId);
    }
    if (!lane) throw new CcxError("not_found", `lane ${laneId} not found`);
    const cmd = [this.shell(), "-l"];
    const env = { CCX_LANE_ID: lane.id };
    await tmux.ensureSession();
    const win = (await tmux.listWindows()).find((w) => w.name === laneId && w.managed !== false);
    if (win && win.ccxKind !== "lane" && win.ccxKind !== undefined) {
      throw new CcxError("conflict", `tmux window "${laneId}" is not a lane shell`);
    }
    if (!win) {
      await tmux.newWindow(laneId, lane.worktreePath, env, cmd, { kind: "lane" });
      return { lane, created: true };
    }
    if (win.paneDead) await tmux.respawn(laneId, lane.worktreePath, env, cmd);
    return { lane, created: false };
  }

  // -- internals ------------------------------------------------------------------------------

  private scheduleScan(): void {
    if (this.stopped) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.scan();
    }, this.deps.debounceMs ?? 300);
    this.debounce.unref?.();
  }

  private async scanOnce(): Promise<void> {
    const projects = this.deps.store.listProjects().filter((p) => p.kind === "workspace" && !p.home);
    const owners = new Map(this.deps.store.listLaneOwners().map((o) => [o.worktreePath, o.threadId]));
    const seen = new Set<string>();
    for (const project of projects) {
      // Not accessible yet (macOS privacy folder, prompt unanswered or denied): keep the lanes we know, scan later.
      if (!folderGate().mayTouch(project.repoPath)) {
        for (const lane of this.lanes.values()) if (lane.projectId === project.id) seen.add(lane.id);
        continue;
      }
      // Child repos, apart from lanes (a workspace of api, web and docs is "3 repos" even with one lane).
      const repos = listChildRepos(project.repoPath);
      if ((this.repos.get(project.id) ?? []).join("\n") !== repos.join("\n") || !this.repos.has(project.id)) {
        this.repos.set(project.id, repos);
        const current = this.deps.store.getProject(project.id);
        if (current) {
          this.deps.bus.publish("project.updated", {
            project: { ...current, childRepos: repos, childRepoCount: repos.length },
          });
        }
      }
      const scanned = await scanWorkspace(project.id, project.repoPath, this.deps.git, {
        withDirty: this.deps.withDirty,
        ...(this.deps.log ? { log: this.deps.log } : {}),
      });
      for (const raw of scanned) {
        if (seen.has(raw.id)) continue; // nested workspaces: first project wins
        seen.add(raw.id);
        this.upsert(project, raw, owners);
      }
    }
    for (const lane of [...this.lanes.values()]) {
      if (seen.has(lane.id)) continue;
      this.lanes.delete(lane.id);
      this.touches.delete(lane.id);
      this.deps.store.deleteLaneOwner(lane.worktreePath);
      this.deps.bus.publish("lane.removed", { laneId: lane.id, projectId: lane.projectId }, lane.threadId);
    }
  }

  private upsert(project: Project, raw: ScannedLane, owners: Map<string, string>): void {
    const before = this.lanes.get(raw.id);
    let owner = owners.get(raw.worktreePath);
    if (owner && !this.deps.store.getThread(owner)) owner = undefined;
    if (!owner && !before) {
      // New lane: the thread whose recent `worktree` command made it.
      const by = this.creator(project.id, raw);
      if (by && this.deps.store.setLaneOwner(raw.worktreePath, by, this.deps.clock.now())) owner = by;
    }
    const lane: Lane = { ...raw, ...(owner ? { threadId: owner } : {}), updatedAt: before?.updatedAt ?? 0 };
    if (before && sameLane(before, lane)) return;
    lane.updatedAt = this.deps.clock.now();
    this.lanes.set(lane.id, lane);
    this.deps.bus.publish("lane.updated", { lane }, lane.threadId);
    if (owner) this.touch(lane, owner);
  }

  /** The thread whose recent `worktree` command most plausibly created `lane`. */
  private creator(projectId: string, lane: ScannedLane): string | undefined {
    const now = this.deps.clock.now();
    const recent = (this.triggers.get(projectId) ?? []).filter((t) => now - t.at < TRIGGER_WINDOW_MS);
    if (recent.length === 0) return undefined;
    const tail = lane.worktreePath.split("/").pop() ?? "";
    const named = recent.filter(
      (t) =>
        t.command.includes(lane.worktreePath) ||
        (tail !== "" && t.command.includes(tail)) ||
        (lane.branch !== "HEAD" && t.command.includes(lane.branch)),
    );
    const pick = (named.length > 0 ? named : recent).at(-1);
    return pick && this.deps.store.getThread(pick.threadId) ? pick.threadId : undefined;
  }

  private attribute(lane: Lane, threadId: string): void {
    if (!this.deps.store.setLaneOwner(lane.worktreePath, threadId, this.deps.clock.now())) return;
    const updated: Lane = { ...lane, threadId, updatedAt: this.deps.clock.now() };
    this.lanes.set(lane.id, updated);
    this.deps.bus.publish("lane.updated", { lane: updated }, threadId);
  }

  private touch(lane: Lane, threadId: string): void {
    const list = this.touches.get(lane.id) ?? [];
    if (!list.includes(threadId)) list.push(threadId);
    this.touches.set(lane.id, list);
    const live = list.filter((id) => {
      const t = this.deps.store.getThread(id);
      return t !== undefined && LIVE.has(t.status);
    });
    const [first, second, ...more] = live;
    if (first === undefined || second === undefined) return;
    const key = `${lane.id}|${[...live].sort().join(",")}`;
    if (this.announced.has(key)) return;
    this.announced.add(key);
    const threadIds: [string, string, ...string[]] = [first, second, ...more];
    this.deps.bus.publish("lane.conflict", { lane: this.lanes.get(lane.id) ?? lane, threadIds }, threadId);
  }

  private threadDeleted(threadId: string): void {
    for (const [id, list] of this.touches) {
      const rest = list.filter((t) => t !== threadId);
      if (rest.length === 0) this.touches.delete(id);
      else this.touches.set(id, rest);
    }
    for (const lane of [...this.lanes.values()]) {
      if (lane.threadId !== threadId) continue;
      // The store row went with the thread (ON DELETE CASCADE); the lane itself is never touched.
      const { threadId: _gone, ...rest } = lane;
      const updated: Lane = { ...rest, updatedAt: this.deps.clock.now() };
      this.lanes.set(lane.id, updated);
      this.deps.bus.publish("lane.updated", { lane: updated });
    }
  }

  /**
   * The project is gone: forget its lanes (`lane.removed` each) and close their shell windows. The worktrees
   * themselves are never touched (ADR 0003).
   */
  private async projectDeleted(projectId: string): Promise<void> {
    const gone = [...this.lanes.values()].filter((l) => l.projectId === projectId);
    this.triggers.delete(projectId);
    for (const lane of gone) {
      this.lanes.delete(lane.id);
      this.touches.delete(lane.id);
      this.deps.store.deleteLaneOwner(lane.worktreePath);
      this.deps.bus.publish("lane.removed", { laneId: lane.id, projectId });
    }
    const tmux = this.deps.tmux;
    if (!tmux?.killWindow || gone.length === 0) return;
    try {
      const shells = new Set(
        (await tmux.listWindows()).filter((w) => w.ccxKind === "lane" && w.managed !== false).map((w) => w.name),
      );
      for (const lane of gone) if (shells.has(lane.id)) await tmux.killWindow(lane.id);
    } catch (err) {
      this.deps.log?.("lanes: closing shells of a deleted project failed", err);
    }
  }

  private shell(): string {
    const candidates = [this.deps.shell, process.env.SHELL, "/bin/zsh", "/bin/sh"];
    for (const c of candidates) if (c?.startsWith("/") && !c.includes("=")) return c;
    return "/bin/sh";
  }
}

function sameLane(a: Lane, b: Lane): boolean {
  return (
    a.threadId === b.threadId &&
    a.branch === b.branch &&
    a.head === b.head &&
    a.base === b.base &&
    a.dirty === b.dirty &&
    a.repo === b.repo &&
    a.worktreePath === b.worktreePath
  );
}

function canonical(path: string): string {
  if (!folderGate().mayTouch(path)) return path;
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
