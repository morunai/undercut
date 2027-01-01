/**
 * ThreadService: orchestrates Store + TmuxServer + WorktreeManager + EventBus (SPEC §4.1, §4.6).
 *
 * - The store row is written before the tmux window is opened, so a crash in between leaves a
 *   thread that recovery recreates; a failed launch rolls the row (and a fresh worktree) back.
 * - claude only ever runs inside tmux (never as a child of the daemon), with CCX_THREAD_ID,
 *   CCX_DAEMON_URL and CCX_HOME in its env (launch.ts). The token is never put in the env.
 * - D4: app/MCP forks get a fresh `--session-id` stored as Thread.pendingSessionId before launch; the hook
 *   ingest confirms it on SessionStart(fork). Opening a fork whose file never appeared re-runs the same fork.
 * - D25/D26/Q10: prompts to a running claude go through PromptInjector (hook-state gate, screen gate,
 *   bracketed paste, re-check, Enter). A dormant / exited / missing window starts claude with the prompt as
 *   its argument (`launched`).
 * - D29: a lazy placeholder is released at most once (TmuxServer.release); D30: after every launch the
 *   screen is probed for the folder-trust dialog (Thread.awaitingTrust), answered only by trustThread (Q12).
 * - Unmanaged threads (principle 4, Q6) have no window: no prompts, no open, no trust; delete never touches
 *   their directory or branch.
 * - Operations on one thread are serialised (KeyedLock); every change publishes an event.
 */

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type {
  AdoptCheckResponse,
  AgentInfo,
  ClaudeModel,
  CreateGroupRequest,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  DeleteGroupResponse,
  DeleteProcess,
  DeleteProjectResponse,
  DeleteTerminalPlan,
  DeleteThreadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  Lane,
  ListBranchesResponse,
  ListGroupsResponse,
  ListWorktreesResponse,
  MoveWorktreeResponse,
  ProcessIdentity,
  Project,
  ProjectDeletePreview,
  ProjectKind,
  ProjectWorktree,
  PromptRequest,
  PromptResponse,
  RecoveryInfo,
  Session,
  SetModelResponse,
  StateSnapshot,
  Thread,
  ThreadActivity,
  ThreadDeletePreview,
  ThreadGroup,
  ThreadHandoff,
  ThreadIconSetBy,
  ThreadPullRequests,
  ThreadStatus,
  ThreadWaits,
  TitleSource,
  UpdateGroupRequest,
  UpdateProjectRequest,
  UpdateThreadRequest,
} from "@ccx/protocol";
import { folderGate } from "../access";
import type { CodexLinks } from "../codex/links";
import { codexDraft, codexTakesText } from "../codex/screen";
import { CcxError } from "../errors";
import { type BranchGit, createBranchGit } from "../git/branches";
import { checkoutOf } from "../git/common-dir";
import { headBranch } from "../git/head";
import { folderNameForBranch, isFolderName } from "../git/worktrees";
import { missed } from "../handoff/service";
import { statuslineForClients } from "../hooks/statusline";
import type {
  AvailableAgents,
  Clock,
  DeleteThreadChoices,
  EventBus,
  IdProvider,
  LaunchMode,
  LaunchSpec,
  ProjectPatch,
  ScreenInspector,
  SpawnOrigin,
  Store,
  ThreadPatch,
  ThreadRecordExtras,
  ThreadService,
  TmuxAdapter,
  TmuxServerControl,
  TmuxWindowInfo,
  WorktreeManager,
} from "../interfaces";
import type { AuditLog } from "../permissions/audit";
import { DEFAULT_AGENT, HOME_PROJECT_ID } from "../store/rows";
import type { ThreadQueries } from "../store/sqlite";
import { ended, isAlive, type Signals } from "../system/ended";
import { singleLine } from "../text";
import { isThreadWindow } from "../tmux/adapter";
import { type ModelChoice, PromptInjector, type PromptTarget } from "../tmux/inject";
import { createScreenInspector } from "../tmux/screen";
import { promptText } from "../tmux/text";
import { createStoreForkSink, type DetectedFork, type ForkThreadSink } from "../transcripts/fork-sink";
import {
  ADOPT_QUIET_MS,
  assertSingleWriter,
  type ClaudeProcessProbe,
  type FolderClaude,
  systemClaudeProbe,
  toAdoptWriter,
  transcriptAgeMs,
  writersUnknown,
  writerVerdict,
} from "./adopt";
import { agentPath } from "./agent-path";
import { branchChange, listBranches, planWorktree, siblingPath, type WorktreeRequest } from "./branches";
import { branchStillDeletable, type DeletePlan, planLaneDeletes, planThreadDelete } from "./delete-plan";
import { writtenSessionsInArgs } from "./elsewhere";
import {
  boundClaude,
  foregroundClaudes,
  isClaudeCommand,
  isShellName,
  type PaneInspector,
  type PaneSnapshot,
  shellIdle,
  systemPaneInspector,
  terminalClaudes,
} from "./foreground";
import { ThreadGroups } from "./groups";
import {
  codexLaunchMode,
  dropPromptFile,
  forkSourceSession,
  HISTORY_REMOVED_NOTE,
  historyRemoved,
  type LaunchContext,
  threadCwd,
} from "./launch";
import { KeyedLock } from "./lock";
import { McpSpawnGuard, type McpSpawnLimits } from "./mcp-caps";
import { claudeGone } from "./monitor";
import { type IngestedTitle, SessionTitleSync, type TitleDelivery } from "./session-title";
import { buildTerminalLaunch, buildThreadLaunch } from "./terminal";
import { isPlaceholderTitle, projectTitles, promptTitle, uniqueTitle } from "./titles";
import { lastLine, unreadAfter } from "./unread";

/** What ThreadService needs from tmux: window ops plus pane-level control on the dedicated server. */
export type ThreadTmux = TmuxAdapter &
  Pick<
    TmuxServerControl,
    "paneRef" | "release" | "setHold" | "respawnPane" | "parkPane" | "capturePane" | "pasteBracketed" | "sendKeysToPane"
  > & {
    /** CliTmuxServer: true when this call released a placeholder (preferred over release). */
    tryRelease?(name: string): Promise<boolean>;
  };

export interface ThreadServiceDeps {
  store: Store & Pick<ThreadQueries, "activateSession">;
  tmux: ThreadTmux;
  worktrees: WorktreeManager;
  bus: EventBus;
  ids: IdProvider;
  clock: Clock;
  /** The user's home folder, where terminals of no project start. */
  home?: string;
  /** A function when the daemon URL is only known after the server binds (ephemeral ports). */
  launch: LaunchContext | (() => LaunchContext);
  /** Worktrees go to `<root>/<repo-name>/<slug>`; default `<repo>/../.ccx-worktrees/...` (git/worktrees.ts). */
  worktreeRoot?: string;
  /** D25 gated injection. Default: PromptInjector over deps.tmux. */
  injector?: Pick<PromptInjector, "inject" | "answerTrust" | "interrupt" | "chooseModel" | "viewAgent" | "viewMain">;
  /** D25.1: pending PermissionRequest cards of a thread (PermissionBroker). Default: none. */
  pendingPermissions?: (threadId: string) => number;
  /** The turn may have ended without a Stop (NeedsInputWatcher.recheck, CodexLinks.recheck). */
  recheckTurn?: (threadId: string) => unknown;
  /** Something was said to the thread's agent (handoff/service.ts). */
  prompted?: (threadId: string, prompt: string) => void;
  /** D4.5: whether a session's transcript exists (TranscriptTailer.locate). Default: assume it does. */
  sessionExists?: (sessionId: string) => Promise<boolean>;
  /** D30 probe after each launch: attempts × intervalMs of capture-pane. false disables. Default 20 × 500 ms. */
  trustProbe?: { attempts: number; intervalMs: number } | false;
  /** ADR 0002 D16/D17: `mcp.spawn` / `mcp.denied` entries. */
  audit?: AuditLog;
  /** ADR 0002 D17 caps for MCP-origin spawns (defaults: DEFAULT_MCP_SPAWN_LIMITS). */
  mcpLimits?: Partial<McpSpawnLimits>;
  /** ADR 0003: observed lanes for snapshots (LaneTracker.list). Absent → snapshots carry no `lanes`. */
  lanes?: () => Lane[];
  /** Workspace child repos as of the last lane scan (Project.childRepos in snapshots). */
  childRepos?: (projectId: string) => string[] | undefined;
  /** Rescan lanes now (LaneTracker.scan), after a delete removed some. */
  laneScan?: () => Promise<void>;
  /** The agents a thread can run (agents-info.ts). Absent → snapshots carry no `availableAgents`, only Claude starts. */
  agents?: AvailableAgents;
  /** The running Codex of threads that have one, and what it leaves behind (codex/links.ts). */
  codex?: Pick<
    CodexLinks,
    | "launching"
    | "prompt"
    | "ready"
    | "interrupt"
    | "models"
    | "choose"
    | "shows"
    | "holder"
    | "halt"
    | "end"
    | "forget"
  >;
  /** Working indicators (ActivityMonitor.list) for snapshots. Absent → snapshots carry no `activities`. */
  activities?: () => ThreadActivity[];
  /** Pull requests by thread (PullRequestTracker.list) for snapshots. */
  pullRequests?: () => ThreadPullRequests[];
  /** What threads wait for from others (ThreadMessages.list) for snapshots. */
  waits?: () => ThreadWaits[];
  /** The last recovery of this daemon run (StateSnapshot.recovery). */
  recovery?: () => RecoveryInfo | undefined;
  log?: (message: string, err?: unknown) => void;
  /**
   * "Move into ccx": claude processes running in a folder and the session each writes (default: ps + lsof, session
   * from arguments only; the daemon adds the sessions hooks reported per pid).
   */
  claudeProbe?: ClaudeProcessProbe;
  /** Terminal threads: the processes on a pane's terminal (threads/foreground.ts). Default: ps. */
  paneInspector?: PaneInspector;
  /** Pids of the claude processes whose hooks reported `sessionId` (ElsewhereTracker). Default: none known. */
  claudePids?: (sessionId: string) => number[];
  /** Whether a process of a window that was cleared still runs, and its end (tests). Default: the system's. */
  signals?: Signals;
  /** How long what runs in a window may take to end when it is hung up on for a handoff. Default 5 s. */
  hangUpMs?: number;
  /**
   * Re-detect claude processes outside ccx (ElsewhereTracker.scan) right before a stopped thread is started, so a
   * session resumed elsewhere meanwhile is never started a second time. Resolves false (or throws) when the scan
   * could not run: the start is refused (409 `writers_unknown`). Default: none (the last scan counts).
   */
  refreshElsewhere?: () => Promise<boolean | undefined>;
  /** How long take over waits for the resumed claude in a terminal tab (its SessionStart). Default 15 s. */
  takeoverVerifyMs?: number;
  /**
   * Child terminals (terminals/service.ts): what deleting a thread stops (`plan`) and closing them (`closeForThread`,
   * before the worktree is removed). Absent: threads have none.
   */
  terminals?: {
    plan(threadId: string): Promise<DeleteTerminalPlan[]>;
    closeForThread(threadId: string): Promise<DeleteTerminalPlan[]>;
  };
  /** Branch queries (git/branches.ts). Default: the git CLI. */
  branchGit?: BranchGit;
  /** Config.branchPrefix: prefix of the branch names ccx makes up (default none). */
  branchPrefix?: string;
  /** Linked worktrees of repo projects (WorktreeTracker): `list` for snapshots, `refresh` reads one project now. */
  projectWorktrees?: {
    list(): ProjectWorktree[];
    refresh(projectId: string): Promise<ProjectWorktree[]>;
  };
  /**
   * Session names follow thread titles both ways (threads/session-title.ts; daemon config `syncSessionTitle`).
   * Absent: off. `locate`: a session's transcript (TranscriptTailer.locate); `retryMs`/`retries` while claude is busy.
   */
  sessionTitles?: { locate?: (sessionId: string) => Promise<string | undefined>; retryMs?: number; retries?: number };
}

/** What a handoff does with the window of a thread (handoff/service.ts), while nothing else happens to the thread. */
export interface ThreadHands {
  /** Refuses when an agent cannot start here: the folder is gone, or the conversation runs in another terminal. */
  check(): Promise<void>;
  /**
   * Ends the agent by hanging up on it, and keeps the window from starting one. False: something did not end, not even
   * when it was killed. Nothing reaches its model any more: Claude Code gets no Esc before that, because it sends what is
   * queued as soon as a turn is interrupted; Codex, which goes on with a turn when it is hung up on, is stopped first.
   */
  clear(message: string): Promise<boolean>;
  /** Starts the agent the thread has now, in the conversation it has now. */
  start(prompt?: string, newSessionId?: string): Promise<void>;
}

/** Thread statuses in which claude sits at its input prompt (PromptInjector accepts a paste). */
const PROMPT_STATUSES: ReadonlySet<ThreadStatus> = new Set(["idle", "done"]);

const DEFAULT_TITLE = "New thread";
const TERMINAL_TITLE = "Terminal";

/** What the thread's window runs right now (D28: never judged by pane_current_command, except legacy). */
type WindowState =
  | { kind: "missing" }
  | {
      kind: "running" | "lazy" | "dead" | "legacy";
      paneId: string;
      windowId?: string;
      exitCode?: number;
      panePid?: number;
    };

export class DaemonThreadService implements ThreadService, ForkThreadSink {
  private readonly locks = new KeyedLock();
  private readonly injector: Pick<
    PromptInjector,
    "inject" | "answerTrust" | "interrupt" | "chooseModel" | "viewAgent" | "viewMain"
  >;
  private readonly screen: ScreenInspector;
  private readonly forkSink: ForkThreadSink;
  private readonly probes = new Map<string, AbortController>();
  private readonly mcp: McpSpawnGuard;
  private readonly titleSync: SessionTitleSync | undefined;
  private readonly groups: ThreadGroups;
  private disposed = false;

  constructor(private readonly deps: ThreadServiceDeps) {
    this.injector = deps.injector ?? new PromptInjector({ tmux: deps.tmux });
    this.screen = createScreenInspector(deps.tmux);
    this.forkSink = createStoreForkSink({ store: deps.store, bus: deps.bus, ids: deps.ids, clock: deps.clock });
    this.groups = new ThreadGroups({ store: deps.store, bus: deps.bus, ids: deps.ids, clock: deps.clock });
    this.mcp = new McpSpawnGuard({
      store: deps.store,
      clock: deps.clock,
      ...(deps.audit ? { audit: deps.audit } : {}),
      ...(deps.mcpLimits ? { limits: deps.mcpLimits } : {}),
    });
    const st = deps.sessionTitles;
    this.titleSync = st
      ? new SessionTitleSync({
          store: deps.store,
          bus: deps.bus,
          deliver: (threadId, title) => this.deliverSessionTitle(threadId, title),
          writerFree: (threadId, sessionId) => this.sessionWriterFree(threadId, sessionId),
          apply: (threadId, title) => this.applySessionTitle(threadId, title),
          autoTitle: (threadId, title) => this.autoTitle(threadId, title, "prompt"),
          ...(st.locate ? { locate: st.locate } : {}),
          ...(st.retryMs !== undefined ? { retryMs: st.retryMs } : {}),
          ...(st.retries !== undefined ? { retries: st.retries } : {}),
          ...(deps.log ? { log: deps.log } : {}),
        })
      : undefined;
  }

  /** Stop background trust probes (daemon shutdown). tmux and claude are left alone. */
  dispose(): void {
    this.disposed = true;
    for (const c of this.probes.values()) c.abort();
    this.probes.clear();
    this.titleSync?.stop();
  }

  // -- projects ---------------------------------------------------------------------------------

  async createProject(req: CreateProjectRequest): Promise<CreateProjectResponse & { created: boolean }> {
    const { path: repoPath, kind } = await this.classify(req.repoPath);
    const existing = this.deps.store.getProjectByRepoPath(repoPath);
    if (existing) {
      // A folder that became a repository since (`git init`): its next threads can have worktrees.
      if (existing.home || kind !== "repo" || existing.kind !== "workspace")
        return { project: existing, created: false };
      const project = this.deps.store.updateProject(existing.id, { kind });
      this.deps.bus.publish("project.updated", { project });
      return { project, created: false };
    }
    const project: Project = {
      id: this.deps.ids.newId("project"),
      name: label(req.name) || basename(repoPath),
      repoPath,
      kind,
      createdAt: this.deps.clock.now(),
      pinned: false,
    };
    // No await between the lookup above and this insert, so concurrent requests cannot both insert.
    this.deps.store.insertProject(project);
    this.deps.bus.publish("project.created", { project });
    return { project, created: true };
  }

  updateProject(projectId: string, req: UpdateProjectRequest): Project {
    const before = this.requireProject(projectId);
    const patch: ProjectPatch = {};
    if (req.name !== undefined) {
      const name = label(req.name);
      if (!name) throw new CcxError("bad_request", "name must not be empty");
      if (name !== before.name) patch.name = name;
    }
    if (req.pinned !== undefined && req.pinned !== before.pinned) patch.pinned = req.pinned;
    if (Object.keys(patch).length === 0) return before;
    const project = this.withChildRepos(this.deps.store.updateProject(projectId, patch));
    this.deps.bus.publish("project.updated", { project });
    return project;
  }

  // -- groups (threads/groups.ts) ----------------------------------------------------------------

  listGroups(projectId: string): ListGroupsResponse {
    return this.groups.list(projectId);
  }

  createGroup(projectId: string, req: CreateGroupRequest): ThreadGroup {
    return this.groups.create(projectId, req);
  }

  updateGroup(groupId: string, req: UpdateGroupRequest): ThreadGroup {
    return this.groups.update(groupId, req);
  }

  deleteGroup(groupId: string): DeleteGroupResponse {
    return this.groups.delete(groupId);
  }

  async deleteProject(
    projectId: string,
    opts: { force: boolean; onProgress?: (p: { done: number; total: number; current?: string }) => void },
  ): Promise<DeleteProjectResponse> {
    this.requireProject(projectId);
    const threads = this.deps.store.listThreads({ projectId });
    if (threads.length > 0 && !opts.force) {
      throw new CcxError(
        "conflict",
        `project ${projectId} still has ${threads.length} thread(s); delete them first or pass force`,
      );
    }
    const project = this.requireProject(projectId);
    const results: DeleteThreadResponse[] = [];
    const order = deletionOrder(threads);
    let done = 0;
    for (const id of order) {
      const t = this.deps.store.getThread(id);
      if (t) {
        opts.onProgress?.({ done, total: order.length, current: `Deleting ${t.title}` });
        // The defaults per thread: work is kept (a dirty worktree stays, an unmerged branch stays).
        results.push(await this.deleteThread(id, { force: false }));
      }
      done++;
    }
    opts.onProgress?.({ done, total: order.length, current: "Removing the project" });
    // A thread created while we were deleting: refuse rather than leave it without a project.
    const late = this.deps.store.listThreads({ projectId });
    if (late.length > 0) throw new CcxError("conflict", `project ${projectId} gained ${late.length} new thread(s)`);
    this.deps.store.deleteProject(projectId);
    this.deps.audit?.write({ kind: "project.delete", projectId, threads: results.length });
    this.deps.bus.publish("project.deleted", { projectId });
    const removed = new Set(results.flatMap((r) => (r.worktreeRemoved && r.worktree ? [r.worktree.path] : [])));
    const keptPaths = unique(
      results.flatMap((r) =>
        r.worktree && !r.worktreeRemoved && r.worktree.path !== project.repoPath ? [r.worktree.path] : [],
      ),
    ).filter((p) => !removed.has(p));
    return { projectId, repoPath: project.repoPath, threads: results, keptPaths };
  }

  /**
   * ADR 0003 detection. Inside a git work tree → `repo`, registered at its canonical top level (a subdirectory
   * registers its repository: otherwise worktrees `<repo>/../.ccx-worktrees` would land inside the checkout).
   * Any other folder → `workspace` at its realpath: claude runs there, with the git repositories inside it, if any.
   */
  private async classify(path: string): Promise<{ path: string; kind: ProjectKind }> {
    if (!isAbsolute(path)) throw new CcxError("bad_request", `repoPath must be absolute: ${path}`);
    await folderGate().require(path);
    if (!existsSync(path)) throw new CcxError("not_found", `repository ${path} not found`);
    const real = realpathSync(path);
    const top = await this.deps.worktrees.topLevel(real);
    // A linked worktree (made outside ccx, e.g. `git worktree add ../repo-feature`) registers its main repository:
    // one project per repository; open the worktree itself with CreateThreadRequest.worktreePath.
    if (top) return { path: checkoutOf(top)?.main ?? top, kind: "repo" };
    if (!statSync(real).isDirectory()) throw new CcxError("bad_request", `${path} is not a folder`);
    if (dirname(real) === real) throw new CcxError("bad_request", "the whole disk cannot be a project");
    // git is missing, or refuses this repository: as a plain folder its threads would all share one checkout.
    if (existsSync(join(real, ".git"))) {
      throw new CcxError("bad_request", `${path} is a git repository that git cannot read; try \`git status\` there`);
    }
    return { path: real, kind: "workspace" };
  }

  /** Project.home, made on first use. When the user has the home folder as a project already, that is it. */
  private homeProject(): Project {
    const repoPath = realpathSync(this.deps.home ?? homedir());
    const existing = this.deps.store.getProject(HOME_PROJECT_ID) ?? this.deps.store.getProjectByRepoPath(repoPath);
    if (existing) return existing;
    this.deps.store.insertProject({
      id: HOME_PROJECT_ID,
      name: "Terminals",
      repoPath,
      kind: "workspace",
      createdAt: this.deps.clock.now(),
      pinned: false,
    });
    const project = this.requireProject(HOME_PROJECT_ID);
    this.deps.bus.publish("project.created", { project });
    return project;
  }

  /** A plain terminal belongs to no checkout, so it can change projects; what runs in it goes on where it is. */
  private projectPatch(thread: Thread, projectId: string | null): ThreadPatch {
    const project = projectId === null ? this.homeProject() : this.requireProject(projectId);
    if (project.id === thread.projectId) return {};
    if (thread.kind !== "terminal" || thread.unmanaged || thread.ownsWorktree) {
      throw new CcxError("conflict", "only a plain terminal can move to another project");
    }
    if (this.deps.store.listThreads({ projectId: thread.projectId }).some((t) => t.parentThreadId === thread.id)) {
      throw new CcxError("conflict", "this terminal has threads below it; move them to the top level first");
    }
    // Like a new terminal there: no worktree or branch of its own. Its folder (cwd) stays.
    return {
      projectId: project.id,
      groupId: null,
      parentThreadId: null,
      worktreePath: "",
      branch: "",
      cwd: threadCwd(thread),
    };
  }

  private async resolveProject(req: CreateThreadRequest): Promise<{ project: Project; created: boolean }> {
    if (req.projectId !== undefined) {
      const project = this.deps.store.getProject(req.projectId);
      if (!project) throw new CcxError("not_found", `project ${req.projectId} not found`);
      return { project, created: false };
    }
    if (req.home) return { project: this.homeProject(), created: false };
    if (req.repoPath === undefined) throw new CcxError("bad_request", "projectId, repoPath or home is required");
    const name = req.projectName;
    return this.createProject(name === undefined ? { repoPath: req.repoPath } : { repoPath: req.repoPath, name });
  }

  // -- threads ----------------------------------------------------------------------------------

  async createThread(req: CreateThreadRequest, origin: SpawnOrigin = {}): Promise<CreateThreadResponse> {
    const spawnedBy = origin.spawnedBy;
    if (spawnedBy !== undefined && req.home) throw new CcxError("bad_request", "MCP spawns name a registered project");
    const release =
      spawnedBy === undefined
        ? undefined
        : this.mcp.admit(spawnedBy, {
            op: "thread",
            ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
            ...(req.repoPath !== undefined ? { repoPath: req.repoPath } : {}),
            ...(req.title !== undefined ? { title: req.title } : {}),
            ...(req.prompt !== undefined ? { prompt: req.prompt } : {}),
          });
    try {
      return await this.createThreadAdmitted(req, spawnedBy);
    } finally {
      release?.();
    }
  }

  private async createThreadAdmitted(
    req: CreateThreadRequest,
    spawnedBy: string | undefined,
  ): Promise<CreateThreadResponse> {
    if (req.home && req.kind !== "terminal") throw new CcxError("bad_request", "home is for terminals");
    const agent = await this.checkAgent(req);
    if (req.kind === "terminal" && req.prompt !== undefined) {
      throw new CcxError("bad_request", "terminal threads take no prompt (type `claude` in the terminal)");
    }
    const { project } = await this.resolveProject(req);
    // Before anything is made (worktree, window): a group of another project is refused.
    if (req.groupId !== undefined) this.groups.check(req.groupId, project.id);
    const id = this.deps.ids.newId("thread");
    const named = this.initialTitle(project.id, req.kind === "terminal", req.title, req.prompt);
    const title = named.title;
    if (project.kind === "workspace") return this.createWorkspaceThread(project, id, named, req, spawnedBy, agent);
    if (req.worktreePath !== undefined) return this.createInWorktree(project, id, named, req, spawnedBy, agent);
    // Default: run in the project folder like a new terminal tab (user decision 2026-12-13); worktree is opt-in.
    const useWorktree =
      req.worktree ?? (req.branch !== undefined || req.baseRef !== undefined || req.useExistingBranch === true);
    let worktreePath = project.repoPath;
    let branch: string;
    let ownsBranch = false;
    let origin: string | undefined;
    if (useWorktree) {
      const made = await this.makeWorktree(project.repoPath, title, req);
      ({ branch, path: worktreePath, ownsBranch, origin } = made);
    } else {
      if (
        req.branch !== undefined ||
        req.baseRef !== undefined ||
        req.useExistingBranch === true ||
        req.fetch === true
      ) {
        throw new CcxError("bad_request", "branch/baseRef/useExistingBranch/fetch require worktree: true");
      }
      branch = await this.currentBranch(project.repoPath);
    }

    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: project.id,
      title,
      titleSource: named.titleSource,
      kind: req.kind ?? "task",
      cwd: worktreePath,
      worktreePath,
      branch,
      // Positive ownership: only what ccx created here may be removed with the thread (never an existing branch).
      ...(useWorktree ? { ownsWorktree: true, ...(ownsBranch ? { ownsBranch: true } : {}) } : {}),
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      ...this.spawned(spawnedBy, project.id, req),
      ...(req.groupId !== undefined ? { groupId: req.groupId } : {}),
      ...agent,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.persistAndLaunch(
      thread,
      { kind: "new" },
      req.prompt,
      async () => {
        if (useWorktree) await this.discardWorktree(project.repoPath, worktreePath, ownsBranch ? branch : undefined);
      },
      origin ? { ownedBranchOrigin: origin } : {},
    );
    return { project, thread: created };
  }

  /** A thread another thread's Claude starts: nested under that one, like the agents it runs, unless it is another project's. */
  private spawned(
    by: string | undefined,
    projectId: string,
    req: CreateThreadRequest,
  ): Pick<Thread, "spawnedBy" | "parentThreadId"> {
    if (by === undefined) return {};
    const nested = req.topLevel !== true && this.deps.store.getThread(by)?.projectId === projectId;
    return { spawnedBy: by, ...(nested ? { parentThreadId: by } : {}) };
  }

  /** CreateThreadRequest.agent as the thread keeps it (absent: Claude). Before anything is made: it can start now. */
  private async checkAgent(req: CreateThreadRequest): Promise<Pick<Thread, "agent">> {
    const id = req.agent;
    if (id === undefined || id === DEFAULT_AGENT) return {};
    if (req.kind === "terminal")
      throw new CcxError("bad_request", "a terminal starts no agent (type its command there)");
    const find = (agents: AgentInfo[] | undefined) => agents?.find((a) => a.id === id);
    let agent = find(this.deps.agents?.current());
    if (!agent) throw new CcxError("bad_request", `unknown agent "${id}"`);
    // Maybe it was installed or signed in to since the last look.
    if (!agent.ready) agent = find(await this.deps.agents?.refresh()) ?? agent;
    if (!agent.ready) throw new CcxError("conflict", agent.reason ?? `${agent.name} cannot start now.`);
    return { agent: id };
  }

  /**
   * A new worktree for a thread (threads/branches.ts planWorktree): a new branch (owned), an existing local branch or
   * a local branch tracking a remote one (never owned); the folder is named after the branch. Returns the creation
   * commit of an owned branch (ownership record).
   */
  private async makeWorktree(
    repo: string,
    title: string,
    req: WorktreeRequest,
  ): Promise<{ branch: string; path: string; ownsBranch: boolean; origin?: string }> {
    const takenPaths = new Set(
      this.deps.store.listThreads().flatMap((t) => [t.worktreePath, t.cwd].filter((p): p is string => !!p)),
    );
    const plan = await planWorktree(
      {
        git: this.git,
        worktrees: this.deps.worktrees,
        takenPaths,
        ...(this.deps.worktreeRoot ? { root: this.deps.worktreeRoot } : {}),
        ...(this.deps.branchPrefix ? { prefix: this.deps.branchPrefix } : {}),
      },
      repo,
      title,
      req,
    );
    await this.deps.worktrees.add(repo, plan.branch, plan.path, {
      createBranch: plan.createBranch,
      ...(plan.baseRef !== undefined ? { baseRef: plan.baseRef } : {}),
      ...(plan.track ? { track: true } : {}),
    });
    const origin = plan.ownsBranch ? await this.git.commitOf(plan.path, "HEAD").catch(() => undefined) : undefined;
    return {
      branch: plan.branch,
      path: plan.path,
      ownsBranch: plan.ownsBranch,
      ...(origin ? { origin } : {}),
    };
  }

  private gitCache: BranchGit | undefined;
  private get git(): BranchGit {
    this.gitCache ??= this.deps.branchGit ?? createBranchGit();
    return this.gitCache;
  }

  /**
   * CreateThreadRequest.worktreePath: a thread in an existing folder of the project (a linked worktree made outside
   * ccx, or the project folder). ccx owns nothing there: deleting the thread never removes it or its branch.
   */
  private async createInWorktree(
    project: Project,
    id: string,
    named: { title: string; titleSource: TitleSource },
    req: CreateThreadRequest,
    spawnedBy: string | undefined,
    agent: Pick<Thread, "agent">,
  ): Promise<CreateThreadResponse> {
    if (
      req.worktree === true ||
      req.branch !== undefined ||
      req.baseRef !== undefined ||
      req.useExistingBranch === true ||
      req.fetch === true
    ) {
      throw new CcxError("bad_request", "worktreePath opens an existing folder: no worktree/branch/baseRef/fetch");
    }
    const wanted = req.worktreePath as string;
    if (!isAbsolute(wanted)) throw new CcxError("bad_request", "worktreePath must be absolute");
    await folderGate().require(wanted);
    if (!existsSync(wanted)) throw new CcxError("not_found", `folder ${wanted} not found`);
    const real = realpathSync(wanted);
    const entry = (await this.deps.worktrees.list(project.repoPath)).find((w) => sameDir(w.path, real));
    if (!entry) {
      throw new CcxError(
        "bad_request",
        `${wanted} is not a worktree of ${project.name} (git worktree list does not show it)`,
      );
    }
    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: project.id,
      title: named.title,
      titleSource: named.titleSource,
      kind: req.kind ?? "task",
      cwd: entry.path,
      worktreePath: entry.path,
      ...(entry.branch ? { branch: entry.branch } : {}),
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      ...this.spawned(spawnedBy, project.id, req),
      ...(req.groupId !== undefined ? { groupId: req.groupId } : {}),
      ...agent,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.persistAndLaunch(thread, { kind: "new" }, req.prompt, async () => {});
    return { project, thread: created };
  }

  /**
   * ADR 0003: claude at the workspace root. ccx creates no worktree and no branch; the worktrees the session
   * makes in the child repos are observed as lanes (lanes/).
   */
  private async createWorkspaceThread(
    project: Project,
    id: string,
    named: { title: string; titleSource: TitleSource },
    req: CreateThreadRequest,
    spawnedBy: string | undefined,
    agent: Pick<Thread, "agent">,
  ): Promise<CreateThreadResponse> {
    if (
      req.worktree === true ||
      req.branch !== undefined ||
      req.baseRef !== undefined ||
      req.useExistingBranch === true ||
      req.worktreePath !== undefined
    ) {
      throw new CcxError(
        "bad_request",
        "workspace projects get no ccx worktree (worktree/branch/baseRef/useExistingBranch/worktreePath refused)",
      );
    }
    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: project.id,
      title: named.title,
      titleSource: named.titleSource,
      kind: req.kind ?? "task",
      cwd: project.repoPath,
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      ...this.spawned(spawnedBy, project.id, req),
      ...(req.groupId !== undefined ? { groupId: req.groupId } : {}),
      ...agent,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.persistAndLaunch(thread, { kind: "new" }, req.prompt, async () => {});
    return { project, thread: created };
  }

  /**
   * Runs under the parent's lock: a concurrent deleteThread(parent) must not decide it owns the
   * worktree (and remove it) while a fork that shares it is being created.
   */
  async forkThread(threadId: string, req: ForkThreadRequest, origin: SpawnOrigin = {}): Promise<ForkThreadResponse> {
    const spawnedBy = origin.spawnedBy;
    const release =
      spawnedBy === undefined
        ? undefined
        : this.mcp.admit(spawnedBy, {
            op: "fork",
            forkOf: threadId,
            ...(req.title !== undefined ? { title: req.title } : {}),
            ...(req.prompt !== undefined ? { prompt: req.prompt } : {}),
          });
    try {
      return await this.locks.run(threadId, () => this.forkLocked(threadId, req, spawnedBy));
    } finally {
      release?.();
    }
  }

  private async forkLocked(
    threadId: string,
    req: ForkThreadRequest,
    spawnedBy: string | undefined,
  ): Promise<ForkThreadResponse> {
    const parent = this.requireThread(threadId);
    const agent = parent.agent ? "Codex" : "Claude";
    const project = this.requireProject(parent.projectId);
    // Said for people (the app shows it as is): what to do, no ids.
    if (!parent.activeSessionId) {
      throw new CcxError(
        "conflict",
        parent.kind === "terminal"
          ? "Nothing to fork yet: start Claude in this terminal (type `claude`) and send a first message."
          : `Nothing to fork yet: ${agent} has not started a conversation in this thread.`,
      );
    }
    if (!parent.canFork && !(await this.sessionHasTranscript(parent.activeSessionId))) {
      throw new CcxError(
        "conflict",
        `Nothing to fork yet: this conversation has no messages. Send ${agent} a message first.`,
      );
    }
    const id = this.deps.ids.newId("thread");
    const explicit = label(req.title);
    const fromPrompt = explicit || req.prompt === undefined ? undefined : promptTitle(req.prompt);
    const titleSource: TitleSource = explicit ? "user" : fromPrompt ? "prompt" : "default";
    const title =
      explicit || uniqueTitle(fromPrompt ?? `${parent.title} (fork)`, projectTitles(this.deps.store, parent.projectId));
    let worktreePath = parent.worktreePath;
    let branch = parent.branch;
    const ownWorktree = req.worktree === true;
    // ADR 0003: a workspace fork shares the workspace root (lanes stay observed, never ccx-made).
    if (project.kind === "workspace" && (ownWorktree || req.branch !== undefined)) {
      throw new CcxError("bad_request", "workspace projects get no ccx worktree (worktree/branch refused)");
    }
    let origin: string | undefined;
    if (ownWorktree) {
      if (!parent.branch) throw new CcxError("conflict", `thread ${threadId} has no branch to fork a worktree from`);
      // Same commit as the parent's branch; claude resumes the parent session from the new
      // directory (ADR 0001 D1: no session-file workaround needed).
      const made = await this.makeWorktree(project.repoPath, title, {
        ...(req.branch !== undefined ? { branch: req.branch } : {}),
        baseRef: parent.branch,
      });
      ({ branch, path: worktreePath, origin } = made);
    }
    // D4: the fork's session id is chosen here, so SessionStart(fork, X) and the transcript file can be
    // matched to this thread without guessing, and recovery can re-run the very same fork. Codex chooses its own.
    const newSessionId = parent.agent ? undefined : randomUUID();
    const now = this.deps.clock.now();
    const thread: Thread = {
      id,
      projectId: parent.projectId,
      title,
      titleSource,
      kind: "fork",
      parentThreadId: parent.id,
      forkedFromSessionId: parent.activeSessionId,
      cwd: ownWorktree && worktreePath ? worktreePath : threadCwd(parent),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(ownWorktree ? { ownsWorktree: true, ownsBranch: true } : {}),
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      ...(newSessionId ? { pendingSessionId: newSessionId } : {}),
      ...(parent.agent ? { agent: parent.agent } : {}),
      ...(spawnedBy !== undefined ? { spawnedBy } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const mode: LaunchMode = {
      kind: "fork",
      sessionId: parent.activeSessionId,
      ...(newSessionId ? { newSessionId } : {}),
    };
    const created = await this.persistAndLaunch(
      thread,
      mode,
      req.prompt,
      async () => {
        if (ownWorktree && worktreePath && branch) await this.discardWorktree(project.repoPath, worktreePath, branch);
      },
      origin ? { ownedBranchOrigin: origin } : {},
    );
    return { thread: created };
  }

  /** The session's transcript exists (it has messages); unknown → assume it does (never block on a failed lookup). */
  private async sessionHasTranscript(sessionId: string): Promise<boolean> {
    if (!this.deps.sessionExists) return true;
    return this.deps.sessionExists(sessionId).catch(() => true);
  }

  /** Insert the row, open the window, store its ids, publish; on a launch failure undo the row and call `undo`. */
  private async persistAndLaunch(
    thread: Thread,
    mode: LaunchMode,
    prompt: string | undefined,
    undo: () => Promise<void>,
    record: ThreadRecordExtras = {},
  ): Promise<Thread> {
    let spec: LaunchSpec;
    try {
      spec = this.spec(thread, mode, prompt);
    } catch (err) {
      await undo();
      throw err;
    }
    try {
      this.deps.store.insertThread(thread, record);
    } catch (err) {
      dropPromptFile(spec);
      await undo().catch((e) => this.deps.log?.(`rollback of ${thread.id} failed`, e));
      throw err;
    }
    let launched: Thread;
    try {
      launched = await this.locks.run(thread.id, async () => {
        await this.deps.tmux.ensureSession();
        if (thread.agent) this.deps.codex?.launching(thread.id, !!prompt?.trim());
        await this.deps.tmux.newWindow(thread.tmuxWindow, spec.cwd, spec.env, spec.cmd);
        return this.storePaneRef(thread.id, false);
      });
    } catch (err) {
      dropPromptFile(spec);
      this.deps.store.deleteThread(thread.id);
      await undo().catch((e) => this.deps.log?.(`rollback of ${thread.id} failed`, e));
      throw err;
    }
    this.deps.bus.publish("thread.created", { thread: launched }, launched.id);
    this.probeTrust(launched.id);
    return launched;
  }

  async sendPrompt(threadId: string, req: PromptRequest, opts: { keepBox?: boolean } = {}): Promise<PromptResponse> {
    return this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "prompts");
      if (missed(thread)) {
        const { from, to } = thread.handoff as ThreadHandoff;
        const name = (id: string) => this.deps.agents?.current().find((a) => a.id === id)?.name ?? id;
        const back = `Try the handoff again, or go back to ${name(from)} first.`;
        throw new CcxError(
          "conflict",
          `${name(to)} did not get the work, so it would not know what this is about. ${back}`,
        );
      }
      const win = await this.window(thread);
      if (win.kind === "running" && thread.agent && this.deps.codex) {
        return this.promptCodex(this.deps.codex, thread, win.paneId, req);
      }
      const claudeOwnsPane = await this.claudeGuard(thread, win);
      if (win.kind === "running") {
        return this.injector.inject(this.promptTarget(thread, win.paneId, claudeOwnsPane), req, {
          makeRoom: opts.keepBox !== true,
        });
      }
      if (req.submit === false) {
        throw new CcxError("conflict", `thread ${threadId} is not running; open it before pasting without submit`);
      }
      this.refuseIfOpenElsewhere(await this.freshOwnership(thread));
      await this.refuseIfHeld(thread);
      // Codex takes a command only when it is typed; on its command line it is something said.
      if (thread.agent && req.asCommand && this.deps.codex) {
        await this.start(thread, win, undefined, false);
        const now = await this.window(thread);
        if (now.kind !== "running") throw new CcxError("conflict", "Codex did not start; look at its terminal.");
        return this.promptCodex(this.deps.codex, thread, now.paneId, req);
      }
      // Dormant, exited or missing: start claude with the prompt as its first message (nothing is typed
      // into a TUI that may still show the trust dialog).
      await this.start(thread, win, req.text, req.asCommand === true);
      return { ok: true, delivery: "launched" };
    });
  }

  /** To Codex itself, so that a draft in its terminal stays. Only what must be typed there goes through the terminal. */
  private async promptCodex(
    codex: NonNullable<ThreadServiceDeps["codex"]>,
    thread: Thread,
    paneId: string,
    req: PromptRequest,
  ): Promise<PromptResponse> {
    if (req.submit !== false && !req.asCommand) {
      const delivery = await codex.prompt(thread.id, req.text, req.whileWorking);
      // Codex shows it only once it is read, which a handoff may prevent.
      if (delivery === "queued") this.deps.prompted?.(thread.id, req.text);
      return { ok: true, delivery };
    }
    const text = promptText(req.text, { asCommand: req.asCommand === true });
    await codex.ready(thread.id, req.submit === false ? "queue" : req.whileWorking);
    const shows = async (is: (capture: string) => boolean, ms: number) => {
      for (const until = Date.now() + ms; ; await Bun.sleep(50)) {
        if (is(await this.deps.tmux.capturePane(paneId, { ansi: true }))) return true;
        if (Date.now() > until) return false;
      }
    };
    await shows(codexTakesText, 5000);
    if (req.submit !== false && (await shows(codexDraft, 0))) {
      throw new CcxError("conflict", "There is unsent text in Codex's input box; send or clear it there first.");
    }
    await this.deps.tmux.pasteBracketed(paneId, text);
    if (req.submit === false) return { ok: true, delivery: "pending" };
    if (!(await shows(codexDraft, 2000))) {
      throw new CcxError("conflict", "The command did not get into Codex's input box; type it in its terminal.");
    }
    // The list of commands opens first; an Enter that comes with the text is taken for a new line.
    await Bun.sleep(300);
    await this.deps.tmux.sendKeysToPane(paneId, ["Enter"]);
    return { ok: true, delivery: "submitted" };
  }

  private promptTarget(thread: Thread, paneId: string, claudeOwnsPane?: () => Promise<boolean>): PromptTarget {
    return {
      threadId: thread.id,
      paneId,
      status: thread.status,
      permissionPending: (this.deps.pendingPermissions?.(thread.id) ?? 0) > 0,
      ...(claudeOwnsPane ? { claudeOwnsPane } : {}),
    };
  }

  /** Terminal threads: refuses unless the thread's own claude is the foreground job; the result checks it again. */
  private async claudeGuard(thread: Thread, win: WindowState): Promise<(() => Promise<boolean>) | undefined> {
    if (thread.kind !== "terminal") return undefined;
    // Never type into a bare shell (the text would run as a command) or another program. The flag alone is not
    // proof (a crashed claude sends no SessionEnd): the thread's own claude (the pid its hooks reported for the
    // active session, else the only claude there) must be the terminal's foreground job, checked again right
    // before the paste and before Enter.
    const inspect = this.deps.paneInspector ?? systemPaneInspector;
    const pid = win.kind === "running" ? win.panePid : undefined;
    const snap = thread.claudeRunning && pid !== undefined ? await inspect(pid).catch(() => undefined) : undefined;
    const expected = thread.activeSessionId ? this.deps.claudePids?.(thread.activeSessionId) : undefined;
    const bound = snap ? boundClaude(snap, expected) : undefined;
    if (!thread.claudeRunning || pid === undefined || bound === undefined) {
      // Only a confirmed death clears the flag (the terminal was inspected: no claude on it at all). A claude
      // that is suspended or behind another job, or a failed inspection, keeps it: the next prompt re-checks.
      if (thread.claudeRunning && snap && terminalClaudes(snap).length === 0) this.clearClaudeRunning(thread.id);
      throw new CcxError("conflict", promptRefusal(thread.id, thread.claudeRunning === true, snap));
    }
    return async () => {
      const now = await inspect(pid).catch(() => undefined);
      return now !== undefined && foregroundClaudes(now).includes(bound);
    };
  }

  async chooseModel(threadId: string, choice: ModelChoice): Promise<SetModelResponse> {
    return this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "choosing a model");
      claudeOnly(thread, "choose the model in its terminal");
      const win = await this.window(thread);
      if (win.kind !== "running") throw new CcxError("conflict", `thread ${threadId} is not running; open it first`);
      const claudeOwnsPane = await this.claudeGuard(thread, win);
      return this.injector.chooseModel(this.promptTarget(thread, win.paneId, claudeOwnsPane), choice);
    });
  }

  /** The models of another agent than Claude, from the thread itself; undefined: Claude's thread. */
  async agentModels(threadId: string): Promise<ClaudeModel[] | undefined> {
    const codex = await this.codexRunning(threadId);
    return codex?.models(threadId);
  }

  /** The same for choosing one. */
  async setAgentModel(threadId: string, wanted: { model?: string; effort?: string }): Promise<boolean> {
    const codex = await this.codexRunning(threadId);
    if (!codex) return false;
    await this.locks.run(threadId, () => codex.choose(threadId, wanted.model, wanted.effort));
    return true;
  }

  private async codexRunning(threadId: string): Promise<ThreadServiceDeps["codex"]> {
    const thread = this.deps.store.getThread(threadId);
    if (!thread?.agent) return undefined;
    if ((await this.window(thread)).kind !== "running") {
      throw new CcxError("conflict", "Open this thread first: Codex names its models while it runs.");
    }
    return this.deps.codex;
  }

  async interruptThread(threadId: string): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "interrupt");
      const win = await this.window(thread);
      if (win.kind !== "running") return;
      if (thread.kind === "terminal" && !thread.claudeRunning) return;
      if (thread.agent && this.deps.codex) return this.deps.codex.interrupt(threadId);
      const claudeOwnsPane = await this.claudeGuard(thread, win);
      await this.injector.interrupt(
        this.promptTarget(thread, win.paneId, claudeOwnsPane),
        // An interrupted turn sends no Stop.
        () => this.deps.recheckTurn?.(threadId),
      );
    });
  }

  async viewAgent(threadId: string, agentId?: string): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "showing an agent");
      claudeOnly(thread, "its agents are shown in its terminal");
      const win = await this.window(thread);
      if (win.kind !== "running") throw new CcxError("conflict", `thread ${threadId} is not running; open it first`);
      const target = this.promptTarget(thread, win.paneId, await this.claudeGuard(thread, win));
      if (agentId === undefined) return this.injector.viewMain(target);
      const path = agentPath(this.deps.store.listAgents({ threadId, kind: "subagent" }), agentId);
      if (!path) throw new CcxError("conflict", `agent ${agentId} of thread ${threadId} is not running`);
      await this.injector.viewAgent(target, path);
    });
  }

  /** For a handoff: the thread and its window to itself. */
  async withHands<T>(threadId: string, work: (hands: ThreadHands) => Promise<T>): Promise<T> {
    return this.locks.run(threadId, () =>
      work({
        check: async () => {
          const thread = this.requireManaged(threadId, "handoff");
          await folderGate().require(threadCwd(thread));
          if (!existsSync(threadCwd(thread))) {
            throw new CcxError("conflict", `The folder ${threadCwd(thread)} no longer exists.`);
          }
          this.refuseIfOpenElsewhere(await this.freshOwnership(thread));
        },
        clear: (message) => this.clearWindow(threadId, message),
        start: async (prompt, newSessionId) => {
          const thread = this.requireThread(threadId);
          const mode = newSessionId ? { kind: "new" as const, newSessionId } : undefined;
          await this.start(thread, await this.window(thread), prompt, false, undefined, mode);
          await this.deps.tmux.setHold?.(thread.tmuxWindow, false);
        },
      }),
    );
  }

  private async clearWindow(threadId: string, message: string): Promise<boolean> {
    const thread = this.requireThread(threadId);
    const win = await this.window(thread);
    if (win.kind === "lazy") await this.deps.tmux.setHold?.(thread.tmuxWindow, true);
    let gone = true;
    if (win.kind === "running" || win.kind === "legacy") {
      const pid = win.panePid;
      const snap = pid === undefined ? undefined : await (this.deps.paneInspector ?? systemPaneInspector)(pid);
      const pids = new Set([...(pid === undefined ? [] : [pid]), ...(snap ? terminalClaudes(snap) : [])]);
      // Should the daemon end now, the window opens what it had.
      const back = buildThreadLaunch(this.launchCtx(), thread, await this.launchMode(thread));
      if (thread.agent) await this.deps.codex?.halt(threadId, 3000);
      await this.deps.tmux.parkPane(thread.tmuxWindow, win.paneId, back, message);
      gone = await ended([...pids], this.deps.hangUpMs ?? 5000, this.deps.signals);
    }
    // A server in the middle of a turn outlives its window.
    if (thread.agent && this.deps.codex) gone = (await this.deps.codex.end(threadId)) && gone;
    return gone;
  }

  async openThread(threadId: string): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "open");
      const win = await this.window(thread);
      if (win.kind === "running") return;
      // Never a second writer: a session running in another terminal is resumed here only by take over.
      this.refuseIfOpenElsewhere(await this.freshOwnership(thread));
      await this.refuseIfHeld(thread);
      if (win.kind === "lazy") {
        // D29.4: one guarded release; the placeholder execs its launch command in the same pane.
        let released = true;
        if (this.deps.tmux.tryRelease) released = await this.deps.tmux.tryRelease(thread.tmuxWindow);
        else await this.deps.tmux.release(thread.tmuxWindow);
        if (released) {
          this.afterStart(thread.id);
          return;
        }
        // Raced with a hook release or the placeholder died: look again.
        const again = await this.window(thread);
        if (again.kind === "running") return;
        await this.start(thread, again, undefined, false);
        return;
      }
      await this.start(thread, win, undefined, false);
    });
  }

  /**
   * The thread after a fresh outside-process scan (when wired): openElsewhere as of now, not the last scan. A scan
   * that failed proves nothing: 409 `writers_unknown`, nothing is started.
   */
  private async freshOwnership(thread: Thread): Promise<Thread> {
    if (!this.deps.refreshElsewhere || !thread.activeSessionId) return thread;
    let ok: boolean | undefined;
    try {
      ok = (await this.deps.refreshElsewhere()) !== false;
    } catch (err) {
      this.deps.log?.("open-elsewhere refresh failed", err);
      ok = false;
    }
    if (!ok) {
      throw writersUnknown(
        threadCwd(thread),
        "the process list could not be read, so it is unknown whether the conversation is open in another terminal",
      );
    }
    return this.deps.store.getThread(thread.id) ?? thread;
  }

  private refuseIfOpenElsewhere(thread: Thread): void {
    const away = thread.openElsewhere;
    if (!away) return;
    const where = [away.app, away.tty].filter(Boolean).join(" ") || "another terminal";
    throw new CcxError(
      "conflict",
      `the session of ${thread.id} is open in ${where} (pid ${away.pids.join(", ")}): take it over first`,
    );
  }

  /** A Codex keeps what it showed open, and only one may write it: after `/fork` also the conversation it comes from. */
  private async refuseIfHeld(thread: Thread): Promise<void> {
    if (!thread.agent || !thread.activeSessionId) return;
    const holder = await this.deps.codex?.holder(thread.activeSessionId, thread.id);
    const other = holder === undefined ? undefined : this.deps.store.getThread(holder);
    if (!other) return;
    throw new CcxError(
      "conflict",
      `This conversation is still open in "${other.title}". Quit Codex there first, or fork this thread to go on from here.`,
    );
  }

  // -- take over (threads/elsewhere.ts) ----------------------------------------------------------

  /**
   * Before take over signals anything: can this thread resume `sessionId` here? Its folder must be accessible and
   * exist, the launch must be buildable, and a terminal tab must have no window, a placeholder or dead pane, or
   * its own shell idle at the prompt (not a program in the foreground, not a shell that `exec`ed something else).
   */
  async prepareTakeover(threadId: string, sessionId: string): Promise<void> {
    const thread = this.requireThread(threadId);
    if (thread.unmanaged) {
      // Moved into ccx like adopt: the folder it runs in.
      const cwd = thread.cwd;
      if (!cwd) throw new CcxError("conflict", `thread ${threadId} has no folder to resume in`);
      await folderGate().require(cwd);
      if (!existsSync(cwd)) throw new CcxError("conflict", `folder ${cwd} no longer exists`);
      return;
    }
    const spec =
      thread.kind === "terminal"
        ? buildTerminalLaunch(this.launchCtx(), thread, { resumeSessionId: sessionId })
        : buildThreadLaunch(this.launchCtx(), thread, { kind: "resume", sessionId });
    await folderGate().require(spec.cwd);
    if (!existsSync(spec.cwd)) throw new CcxError("conflict", `folder ${spec.cwd} of ${threadId} no longer exists`);
    if (thread.kind !== "terminal") return;
    const win = await this.window(thread);
    if (win.kind !== "running") return;
    if (!(await this.idleShell(win))) {
      throw new CcxError(
        "conflict",
        `terminal ${threadId} is busy (a program runs in its foreground): quit it there, then take over`,
      );
    }
  }

  /** The pane's own process is a shell sitting at its prompt (nothing in its foreground). */
  private async idleShell(win: Extract<WindowState, { paneId: string }>): Promise<boolean> {
    if (win.panePid === undefined) return false;
    const snap = await (this.deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined);
    return snap !== undefined && shellIdle(snap);
  }

  /**
   * After take over ended the outside writers: resume `sessionId` here. Claude threads open as usual; a terminal
   * tab gets a fresh login shell that resumes the session (its idle shell is replaced), and succeeds only once that
   * claude reported SessionStart for the session and is the tab's foreground job.
   */
  async resumeAfterTakeover(threadId: string, sessionId: string): Promise<void> {
    const thread = this.requireManaged(threadId, "take over");
    if (thread.kind !== "terminal") {
      await this.openThread(threadId);
      return;
    }
    const paneId = await this.locks.run(threadId, async () => {
      const current = this.requireManaged(threadId, "take over");
      const win = await this.window(current);
      if (win.kind === "running" && !(await this.idleShell(win))) {
        throw new CcxError(
          "conflict",
          `terminal ${threadId} became busy; resume with \`claude --resume ${sessionId}\``,
        );
      }
      const spec = buildTerminalLaunch(this.launchCtx(), current, { resumeSessionId: sessionId });
      await folderGate().require(spec.cwd);
      await this.deps.tmux.ensureSession();
      // Not running until the resumed claude's SessionStart says so (verified below).
      if (current.claudeRunning) this.clearClaudeRunning(threadId);
      if (win.kind === "missing") await this.deps.tmux.newWindow(current.tmuxWindow, spec.cwd, spec.env, spec.cmd);
      else await this.deps.tmux.respawnPane(win.paneId, spec, { kill: win.kind !== "dead" });
      this.afterStart(threadId);
      return (await this.window(current)).kind === "missing" ? undefined : current.tmuxWindow;
    });
    if (!paneId) throw new CcxError("internal", `terminal ${threadId} has no window after take over`);
    // Hook-driven: wait (cheap store reads, bounded backoff) for SessionStart of that session; then check once
    // that its claude is the tab's foreground job.
    const deadline = Date.now() + (this.deps.takeoverVerifyMs ?? 15_000);
    for (let wait = 50; ; wait = Math.min(wait * 2, 500)) {
      const t = this.requireThread(threadId);
      if (t.claudeRunning && this.resumed(t, sessionId)) {
        const win = await this.window(t);
        const snap =
          win.kind === "running" && win.panePid !== undefined
            ? await (this.deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined)
            : undefined;
        const active = t.activeSessionId as string;
        if (snap && boundClaude(snap, this.deps.claudePids?.(active)) !== undefined) return;
      }
      if (Date.now() > deadline) {
        throw new CcxError(
          "internal",
          `claude did not resume in terminal ${threadId}; run \`claude --resume ${sessionId}\``,
        );
      }
      await Bun.sleep(wait);
    }
  }

  /**
   * Recovery: did claude really come back with `sessionId` in the thread's tab (QA 2026-12-15: a terminal's resumed
   * claude that ended at once was announced as running)? True once a live claude on the pane's terminal runs it:
   * its hooks reported that session for its pid (SessionStart), or its arguments name it (`--resume <id>`) and it
   * stayed up for `stableMs`. Polls until `timeoutMs`; false then (list it as ready to resume).
   */
  async verifyResumed(
    threadId: string,
    sessionId: string,
    opts: { timeoutMs?: number; stableMs?: number; intervalMs?: number } = {},
  ): Promise<boolean> {
    const deadline = Date.now() + (opts.timeoutMs ?? 12_000);
    const stableMs = opts.stableMs ?? 1500;
    let seen: { pid: number; since: number } | undefined;
    for (;;) {
      const thread = this.deps.store.getThread(threadId);
      if (!thread || thread.unmanaged || !thread.tmuxWindow) return false;
      if (thread.agent) {
        if (this.deps.codex?.shows(threadId, sessionId)) return true;
        if (Date.now() > deadline) return false;
        await Bun.sleep(opts.intervalMs ?? 250);
        continue;
      }
      const hooked = this.deps.claudePids?.(sessionId) ?? [];
      const found = await this.liveClaudeOf(thread, sessionId, hooked);
      if (found !== undefined) {
        if (hooked.includes(found)) return true;
        if (seen?.pid !== found) seen = { pid: found, since: Date.now() };
        else if (Date.now() - seen.since >= stableMs) return true;
      } else seen = undefined;
      if (Date.now() > deadline) return false;
      await Bun.sleep(opts.intervalMs ?? 250);
    }
  }

  /** A claude on the thread's pane terminal that writes `sessionId` (hook pid, or by its arguments). */
  private async liveClaudeOf(
    thread: Thread,
    sessionId: string,
    hooked: readonly number[],
  ): Promise<number | undefined> {
    const win = await this.window(thread).catch((): WindowState => ({ kind: "missing" }));
    if (win.kind !== "running" || win.panePid === undefined) return undefined;
    const snap = await (this.deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined);
    if (!snap) return undefined;
    const p = snap.processes.find(
      (p) =>
        isClaudeCommand(p.comm, p.args) &&
        (hooked.includes(p.pid) || writtenSessionsInArgs(p.args).includes(sessionId)),
    );
    return p?.pid;
  }

  /** The thread's active session is `sessionId`, or was resumed from it (a resume that got a new id). */
  private resumed(thread: Thread, sessionId: string): boolean {
    const active = thread.activeSessionId;
    if (!active) return false;
    return active === sessionId || this.deps.store.getSession(active)?.parentSessionId === sessionId;
  }

  /** openElsewhere set/cleared: hold or free the window's lazy placeholder (it must not start a second writer). */
  holdChanged(threadId: string, held: boolean): void {
    const thread = this.deps.store.getThread(threadId);
    if (!thread || thread.unmanaged || !thread.tmuxWindow || !this.deps.tmux.setHold) return;
    this.deps.tmux.setHold(thread.tmuxWindow, held).catch((err) => this.deps.log?.(`hold ${threadId} failed`, err));
  }

  /** A terminal's claude is gone without a SessionEnd (crash, kill): drop the stale flag. */
  private clearClaudeRunning(threadId: string): void {
    claudeGone({ store: this.deps.store, bus: this.deps.bus, threads: this }, threadId);
  }

  /**
   * GET /v1/threads/:id/adopt: what moving the session into ccx would do now (nothing changes). Writers are the claude
   * processes in the session's folder, each with the conversation it writes when known (threads/adopt.ts).
   */
  async checkAdopt(threadId: string): Promise<AdoptCheckResponse> {
    const thread = this.requireThread(threadId);
    if (!thread.unmanaged) throw new CcxError("conflict", `thread ${threadId} is already managed by ccx`);
    const sessionId = thread.activeSessionId;
    const cwd = thread.cwd;
    if (!sessionId || !cwd) throw new CcxError("conflict", `thread ${threadId} has no session/folder to resume`);
    await folderGate().require(cwd);
    const age = transcriptAgeMs(this.deps.store.getSession(sessionId)?.transcriptPath, this.deps.clock.now());
    let writers: FolderClaude[];
    try {
      writers = await (this.deps.claudeProbe ?? systemClaudeProbe).claudesIn(cwd);
    } catch (err) {
      if (!(err instanceof CcxError && err.code === "writers_unknown")) throw err;
      // Could not check is not "no writers": refused until a check succeeds (no confirmation can stand in for it).
      return {
        ok: false,
        needsConfirmation: false,
        reason: err.message,
        writersUnknown: true,
        sessionId,
        cwd,
        writers: [],
        ...(age !== undefined ? { quietForMs: Math.max(0, Math.round(age)) } : {}),
      };
    }
    let reason: string | undefined;
    try {
      if (age !== undefined && age < ADOPT_QUIET_MS) throw quietError(age);
      assertSingleWriter(writers, sessionId, cwd);
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
    const verdicts = writers.map((w) => writerVerdict(w, sessionId));
    return {
      ok: reason === undefined,
      needsConfirmation:
        verdicts.includes("unknown_session") &&
        !verdicts.includes("same_session") &&
        (age === undefined || age >= ADOPT_QUIET_MS),
      ...(reason !== undefined ? { reason } : {}),
      sessionId,
      cwd,
      writers: writers.map((w) => toAdoptWriter(w, sessionId)),
      ...(age !== undefined ? { quietForMs: Math.max(0, Math.round(age)) } : {}),
    };
  }

  /**
   * POST /v1/threads/:id/adopt. Never a second writer: refused (409) while a claude in the folder writes this session,
   * or one whose session cannot be told (bare `claude`, `-c`, `--continue`) unless the user confirmed exactly those
   * processes (`confirm`, pid + start time) as another conversation, or `force` (legacy: skips the unknown ones, never
   * the same session). Checked again immediately before the window is launched; a change there rolls the move back.
   * A probe that could not check (process list or a process's folder unreadable) is 409 `writers_unknown`, also with
   * force: never a launch.
   * `skipQuietCheck`: take over just ended the outside writer (threads/elsewhere.ts), so a recent write is fine.
   */
  async adoptThread(
    threadId: string,
    opts: { force?: boolean; skipQuietCheck?: boolean; confirm?: readonly ProcessIdentity[] } = {},
  ): Promise<Thread> {
    return this.locks.run(threadId, async () => {
      const thread = this.requireThread(threadId);
      if (!thread.unmanaged) throw new CcxError("conflict", `thread ${threadId} is already managed by ccx`);
      const sessionId = thread.activeSessionId;
      const cwd = thread.cwd;
      if (!sessionId || !cwd) throw new CcxError("conflict", `thread ${threadId} has no session/folder to resume`);
      await folderGate().require(cwd);
      if (!existsSync(cwd)) throw new CcxError("conflict", `folder ${cwd} no longer exists`);
      const session = this.deps.store.getSession(sessionId);
      const age = transcriptAgeMs(session?.transcriptPath, this.deps.clock.now());
      if (!opts.skipQuietCheck && age !== undefined && age < ADOPT_QUIET_MS) throw quietError(age);
      const probe = this.deps.claudeProbe ?? systemClaudeProbe;
      const writerCheck = async () => {
        assertSingleWriter(await probe.claudesIn(cwd), sessionId, cwd, {
          ...(opts.force ? { force: true } : {}),
          ...(opts.confirm ? { confirm: opts.confirm } : {}),
        });
      };
      await writerCheck();
      // A managed thread now: its own window (named by id), resuming the session in its folder, no worktree.
      const updated = this.deps.store.updateThread(threadId, {
        unmanaged: false,
        tmuxWindow: thread.id,
        worktreePath: cwd,
        status: "dormant",
      });
      this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
      try {
        const win = await this.window(updated);
        // Immediately before tmux starts claude: the folder's writers once more.
        if (win.kind !== "running") await this.start(updated, win, undefined, false, writerCheck);
      } catch (err) {
        // Not moved: back to the outside session exactly as it was (no window was started).
        const reverted = this.deps.store.updateThread(threadId, {
          unmanaged: true,
          tmuxWindow: thread.tmuxWindow,
          worktreePath: thread.worktreePath ?? "",
          status: thread.status,
        });
        this.deps.bus.publish("thread.updated", { thread: reverted }, threadId);
        throw err;
      }
      this.deps.audit?.write({
        kind: "thread.adopt",
        threadId,
        sessionId,
        cwd,
        force: opts.force === true,
        confirmed: (opts.confirm ?? []).map((p) => p.pid),
      });
      return this.requireThread(threadId);
    });
  }

  async trustThread(threadId: string): Promise<void> {
    await this.locks.run(threadId, async () => {
      const thread = this.requireManaged(threadId, "trust");
      claudeOnly(thread, "answer its questions in its terminal");
      const win = await this.window(thread);
      if (win.kind !== "running") throw new CcxError("conflict", `thread ${threadId} is not running`);
      await this.injector.answerTrust(threadId, win.paneId);
      const current = this.requireThread(threadId);
      if (current.awaitingTrust) {
        const updated = this.deps.store.updateThread(threadId, { awaitingTrust: false });
        this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
        if (updated.status === "needs_input") this.setStatus(threadId, "idle");
      }
    });
  }

  /** (Re)start claude in the thread's window: pending fork (D4.5), resume, or a new session. */
  private async start(
    thread: Thread,
    win: WindowState,
    prompt: string | undefined,
    asCommand: boolean,
    /** Last check right before tmux starts the process (throws to abort; nothing was started). */
    beforeLaunch?: () => Promise<void>,
    /** Default: what the thread has. */
    wanted?: LaunchMode,
  ): Promise<void> {
    const mode = wanted ?? (await this.launchMode(thread));
    // A missing or placeholder window means tmux lost it: a terminal whose claude was running resumes it.
    const recovering = win.kind === "missing" || win.kind === "lazy" || win.kind === "legacy";
    // Session name: a title queued for the session (or a new session of a thread the user named) goes in as --name.
    const name = this.titleSync?.launchName(thread, mode.kind !== "resume");
    const spec = buildThreadLaunch(this.launchCtx(), thread, mode, prompt, {
      asCommand,
      recovering,
      ...(name ? { name } : {}),
    });
    if (thread.kind === "terminal" && thread.claudeRunning && !(recovering && mode.kind === "resume")) {
      const cleared = this.deps.store.updateThread(thread.id, { claudeRunning: false });
      this.deps.bus.publish("thread.updated", { thread: cleared }, thread.id);
    }
    try {
      await folderGate().require(spec.cwd);
      if (!existsSync(spec.cwd)) {
        throw new CcxError("conflict", `worktree ${spec.cwd} of thread ${thread.id} no longer exists`);
      }
      await this.deps.tmux.ensureSession();
      await beforeLaunch?.();
      if (thread.agent) this.deps.codex?.launching(thread.id, !!prompt?.trim());
      if (win.kind === "missing") {
        await this.deps.tmux.newWindow(thread.tmuxWindow, spec.cwd, spec.env, spec.cmd);
      } else {
        // A live pane here is a placeholder (lazy or legacy dormant): replace it; a dead pane is respawned.
        await this.deps.tmux.respawnPane(win.paneId, spec, { kill: win.kind !== "dead" });
      }
    } catch (err) {
      dropPromptFile(spec);
      throw err;
    }
    this.afterStart(thread.id);
  }

  /** After a launch or release: store pane ids, leave dormant/exited, drop the exit code, probe for trust. */
  private afterStart(threadId: string): void {
    void this.storePaneRef(threadId, true)
      .catch((err) => this.deps.log?.(`pane ids of ${threadId} unavailable`, err))
      .finally(() => this.probeTrust(threadId));
    const current = this.deps.store.getThread(threadId);
    if (!current) return;
    if (current.exitCode !== undefined || current.lastExit) {
      const updated = this.deps.store.updateThread(threadId, { exitCode: null, lastExit: null });
      this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
    }
    if (current.status === "dormant" || current.status === "exited" || current.status === "failed") {
      this.setStatus(threadId, "idle");
    }
  }

  /** D1 / D4.5: what a (re)start runs. */
  private async launchMode(thread: Thread): Promise<LaunchMode> {
    const exists = this.deps.sessionExists;
    if (thread.agent) return codexLaunchMode(thread, exists ?? (async () => true));
    const pending = thread.pendingSessionId;
    if (pending && (!exists || !(await exists(pending).catch(() => false)))) {
      const source = forkSourceSession(this.deps.store, thread, pending);
      if (!source || source === pending) {
        throw new CcxError(
          "conflict",
          `fork ${thread.id} cannot be started again: the session it was forked from is unknown (fork its source thread again)`,
        );
      }
      return { kind: "fork", sessionId: source, newSessionId: pending };
    }
    if (thread.activeSessionId) {
      // Claude Code writes a session's transcript only on its first message: a session quit before that
      // cannot be resumed ("No conversation found with session ID"), so the thread starts a new one.
      const resumable = !exists || (await exists(thread.activeSessionId).catch(() => true));
      if (resumable) return { kind: "resume", sessionId: thread.activeSessionId };
      historyRemoved(this.deps, thread);
    }
    return { kind: "new" };
  }

  private async window(thread: Thread): Promise<WindowState> {
    const win = (await this.deps.tmux.listWindows()).find((w) => w.name === thread.tmuxWindow && isThreadWindow(w));
    if (!win?.paneId) return { kind: "missing" };
    const base = {
      paneId: win.paneId,
      ...(win.panePid !== undefined ? { panePid: win.panePid } : {}),
      ...(win.windowId ? { windowId: win.windowId } : {}),
      ...(win.paneDeadStatus !== undefined ? { exitCode: win.paneDeadStatus } : {}),
    };
    if (win.paneDead) return { kind: "dead", ...base };
    if ((win as TmuxWindowInfo & { lazy?: boolean }).lazy) return { kind: "lazy", ...base };
    // Windows recreated by the legacy (pre-D29) recovery run an inert placeholder, recognised by its positive
    // marker only: a terminal tab's foreground `sleep 600` is the user's job, never a placeholder.
    if (win.legacyDormant && thread.kind !== "terminal") return { kind: "legacy", ...base };
    return { kind: "running", ...base };
  }

  /** D27: remember `#{window_id}` / `#{pane_id}`; publishes thread.updated when `publish` and they changed. */
  private async storePaneRef(threadId: string, publish: boolean): Promise<Thread> {
    const thread = this.requireThread(threadId);
    const ref = await this.deps.tmux.paneRef(thread.tmuxWindow);
    if (!ref || (ref.windowId === thread.tmuxWindowId && ref.paneId === thread.tmuxPaneId)) return thread;
    const updated = this.deps.store.updateThread(threadId, { tmuxWindowId: ref.windowId, tmuxPaneId: ref.paneId });
    if (publish) this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
    return updated;
  }

  /**
   * D30: after a launch, look at the screen a few times; the folder-trust dialog sets awaitingTrust so the
   * app can offer the one-click human answer (Q12). Stops at the first recognised screen.
   */
  private probeTrust(threadId: string): void {
    const cfg = this.deps.trustProbe ?? { attempts: 20, intervalMs: 500 };
    if (cfg === false || this.disposed) return;
    const probed = this.deps.store.getThread(threadId);
    if (probed?.kind === "terminal" || probed?.agent) return; // a shell or another agent, not claude
    this.probes.get(threadId)?.abort();
    const ctl = new AbortController();
    this.probes.set(threadId, ctl);
    const run = async () => {
      for (let i = 0; i < cfg.attempts && !ctl.signal.aborted; i++) {
        await Bun.sleep(cfg.intervalMs);
        if (ctl.signal.aborted) return;
        const thread = this.deps.store.getThread(threadId);
        if (!thread?.tmuxPaneId) return;
        const state = await this.screen.inspect(thread.tmuxPaneId).catch(() => undefined);
        if (state === undefined) return; // pane gone
        if (state === "trust") {
          if (!thread.awaitingTrust) {
            const updated = this.deps.store.updateThread(threadId, { awaitingTrust: true });
            this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
            // It waits for the user like any other question: lists, counts and notifications go by the status.
            this.setStatus(threadId, "needs_input");
          }
          return;
        }
        if (state !== "unknown") return;
      }
    };
    void run()
      .catch((err) => this.deps.log?.(`trust probe of ${threadId} failed`, err))
      .finally(() => {
        if (this.probes.get(threadId) === ctl) this.probes.delete(threadId);
      });
  }

  /**
   * DELETE /v1/threads/:id. `opts`: the user's choices (threads/delete-plan.ts; absent = the defaults: remove an
   * owned clean worktree, delete an owned merged branch). The thread's branch is read from git first.
   */
  async deleteThread(threadId: string, opts: DeleteThreadOptions): Promise<DeleteThreadResponse> {
    return this.locks.run(threadId, async () => {
      await this.syncBranchLocked(threadId);
      const thread = this.requireThread(threadId);
      const project = this.requireProject(thread.projectId);
      const others = this.deps.store.listThreads({ projectId: project.id }).filter((t) => t.id !== threadId);
      const plan = await this.planDelete(thread, project, others, opts);
      // A choice that cannot be honoured (dirty without discardChanges, not owned, …): nothing changes.
      if (plan.blocked) throw plan.blocked;
      // Still used by another thread (a fork sharing it): that thread becomes the owner.
      if (plan.heir) {
        const record =
          thread.ownsBranch && plan.heir.branch === thread.branch
            ? this.deps.store.getBranchRecord(threadId)
            : undefined;
        const updated = this.deps.store.updateThread(plan.heir.id, {
          ownsWorktree: true,
          ...(record ? { ownsBranch: true, ownedBranch: record.branch, ownedBranchOrigin: record.origin ?? null } : {}),
        });
        this.deps.bus.publish("thread.updated", { thread: updated }, updated.id);
      }
      const stopped = await this.terminalProcesses(thread);
      const windowKilled = thread.tmuxWindow ? await this.deps.tmux.killWindow(thread.tmuxWindow) : false;
      // Whatever agent it has now: a thread that was once with Codex has files of it.
      await this.deps.codex?.end(threadId);
      // Its child shells go too, before the folder they run in may be removed.
      const terminals = (await this.deps.terminals?.closeForThread(threadId)) ?? [];
      const wm = this.deps.worktrees;
      let worktreeRemoved = false;
      let branchDeleted = false;
      const worktree = plan.worktree;
      if (worktree?.action === "remove") {
        worktreeRemoved = await this.ignoreNotFound(() =>
          wm.remove(project.repoPath, worktree.path, { force: plan.discard, submodules: true }),
        );
        const planned = plan.branch;
        if (planned?.action === "delete") {
          // Checked again now (the plan may be older than the last commit): merged, or the tip the user confirmed.
          const deps = { worktrees: wm, git: this.git };
          if (await branchStillDeletable(deps, project.repoPath, planned, opts)) {
            // -D so a merge into origin/<default> (or a non-HEAD default branch) counts.
            branchDeleted = await this.ignoreNotFound(() =>
              wm.deleteBranch(project.repoPath, planned.name, { force: true }),
            );
          } else {
            plan.branch = {
              ...planned,
              action: "keep",
              reason: "unmerged",
              reasonText: `Branch ${planned.name} stays: it has commits that are not merged.`,
            };
          }
        }
      }

      // Workspace lanes the user picked (attributed to this thread; never a child repo's main checkout).
      const lanes = [];
      for (const lane of plan.lanes ?? []) {
        if (lane.action !== "remove") {
          lanes.push(lane);
          continue;
        }
        const removed = await this.ignoreNotFound(() => wm.remove(lane.repo, lane.path, { force: plan.discard }));
        let branchGone = false;
        if (removed && lane.branchAction === "delete" && lane.branch) {
          const name = lane.branch;
          branchGone = await this.ignoreNotFound(() => wm.deleteBranch(lane.repo, name, { force: true }));
        }
        lanes.push({
          ...lane,
          ...(removed ? {} : { action: "keep" as const }),
          ...(branchGone ? {} : { branchAction: "keep" as const }),
        });
      }
      if (lanes.some((l) => l.action === "remove")) void this.deps.laneScan?.();

      const children = this.deps.store.listThreads({ parentThreadId: threadId });
      // The user deleted these conversations: never rediscovered from their transcripts (only new activity).
      const sessions = [thread.activeSessionId, thread.pendingSessionId, ...thread.sessionIds].filter(
        (s): s is string => !!s,
      );
      const own = this.deps.store.listSessions({ threadId }).flatMap((s) => (s.agent ? [s.id] : []));
      this.deps.store.dismissSessions([...new Set(sessions)], this.deps.clock.now());
      this.deps.store.deleteThread(threadId);
      this.deps.codex?.forget(own);
      this.probes.get(threadId)?.abort();
      this.deps.bus.publish("thread.deleted", { threadId }, threadId);
      for (const child of children) {
        const orphan = this.deps.store.getThread(child.id);
        if (orphan) this.deps.bus.publish("thread.updated", { thread: orphan }, orphan.id);
      }
      const kept = worktree?.action === "keep" && worktree.owned === true && worktree.reason !== "shared";
      return {
        threadId,
        windowKilled,
        worktreeRemoved,
        branchDeleted,
        ...(kept && worktree ? { keptWorktree: worktree.path } : {}),
        // `remove` / `delete`: gone now (removed, or it already was).
        ...(worktree ? { worktree } : {}),
        ...(plan.branch ? { branch: plan.branch } : {}),
        ...(lanes.length > 0 ? { lanes } : {}),
        ...(stopped.length > 0 ? { stopped } : {}),
        ...(terminals.length > 0 ? { terminals } : {}),
      };
    });
  }

  /** GET /v1/threads/:id/delete-preview: exactly what deleteThread with the same choices would do now. */
  async previewDeleteThread(threadId: string, opts: DeleteThreadOptions): Promise<ThreadDeletePreview> {
    await this.syncBranch(threadId);
    const thread = this.requireThread(threadId);
    const project = this.requireProject(thread.projectId);
    const others = this.deps.store.listThreads({ projectId: project.id }).filter((t) => t.id !== threadId);
    return this.preview(thread, project, others, opts);
  }

  /** GET /v1/projects/:id/delete-preview: exactly what deleteProject(force) would do now. */
  async previewDeleteProject(projectId: string): Promise<ProjectDeletePreview> {
    const project = this.requireProject(projectId);
    for (const t of this.deps.store.listThreads({ projectId })) await this.syncBranch(t.id);
    const all = this.deps.store.listThreads({ projectId });
    // Simulate the deletion order: each thread sees only the threads still there when its turn comes.
    const remaining = new Map(all.map((t) => [t.id, t] as const));
    const threads: ThreadDeletePreview[] = [];
    for (const id of deletionOrder(all)) {
      const thread = remaining.get(id) as Thread;
      remaining.delete(id);
      const preview = await this.preview(thread, project, [...remaining.values()], { force: false });
      if (preview.newWorktreeOwner) {
        const heir = remaining.get(preview.newWorktreeOwner);
        if (heir) remaining.set(heir.id, { ...heir, ownsWorktree: true });
      }
      threads.push(preview);
    }
    const removedPaths = unique(threads.flatMap((t) => (t.worktree?.action === "remove" ? [t.worktree.path] : [])));
    const keptPaths = unique(
      threads.flatMap((t) =>
        t.worktree?.action === "keep" && t.worktree.path !== project.repoPath ? [t.worktree.path] : [],
      ),
    ).filter((p) => !removedPaths.includes(p));
    return {
      projectId,
      name: project.name,
      repoPath: project.repoPath,
      mainRepoTouched: false,
      requiresForce: all.length > 0,
      threads,
      removedPaths,
      keptPaths,
      deletedBranches: unique(threads.flatMap((t) => (t.branch?.action === "delete" ? [t.branch.name] : []))),
      lanes: (this.deps.lanes?.() ?? []).filter((l) => l.projectId === projectId).map((l) => l.id),
    };
  }

  private async preview(
    thread: Thread,
    project: Project,
    others: readonly Thread[],
    opts: DeleteThreadOptions,
  ): Promise<ThreadDeletePreview> {
    const plan = await this.planDelete(thread, project, others, opts);
    const windows = thread.tmuxWindow ? await this.deps.tmux.listWindows().catch(() => []) : [];
    const closesTab = windows.some((w) => w.name === thread.tmuxWindow && isThreadWindow(w));
    const terminals = (await this.deps.terminals?.plan(thread.id)) ?? [];
    return {
      threadId: thread.id,
      title: thread.title,
      kind: thread.kind,
      closesTab,
      processes: await this.terminalProcesses(thread),
      ...(plan.worktree ? { worktree: plan.worktree } : {}),
      ...(plan.branch ? { branch: plan.branch } : {}),
      ...(plan.lanes?.length ? { lanes: plan.lanes } : {}),
      mainRepoTouched: false,
      conversationKept: thread.sessionIds.length > 0 || thread.activeSessionId !== undefined,
      requiresForce: plan.needsForce,
      ...(plan.blocked ? { blocked: plan.blocked.message } : {}),
      childrenMovedToTopLevel: others.filter((t) => t.parentThreadId === thread.id).map((t) => t.id),
      ...(plan.heir ? { newWorktreeOwner: plan.heir.id } : {}),
      ...(terminals.length > 0 ? { terminals } : {}),
    };
  }

  /**
   * What deleting `thread` does to its folder and branch, given the threads that remain (`others`) and the user's
   * choices (threads/delete-plan.ts). Only a worktree / branch ccx created for this thread (positive, persisted
   * evidence) is ever removed. Reads git; changes nothing.
   */
  private async planDelete(
    thread: Thread,
    project: Project,
    others: readonly Thread[],
    opts: DeleteThreadOptions,
  ): Promise<DeletePlan> {
    const deps = { worktrees: this.deps.worktrees, git: this.git };
    const plan = await planThreadDelete(deps, thread, project, others, opts);
    if (project.kind !== "workspace") return plan;
    // ADR 0003: the lanes attributed to this thread, kept unless the user picks them (removeLanes).
    const mine = (this.deps.lanes?.() ?? []).filter((l) => l.threadId === thread.id && l.projectId === project.id);
    if (mine.length === 0 && !opts.removeLanes?.length && !opts.deleteLaneBranches?.length) return plan;
    const lanes = await planLaneDeletes(deps, mine, opts);
    const blocked = plan.blocked ?? lanes.blocked;
    return { ...plan, lanes: lanes.lanes, ...(blocked ? { blocked, needsForce: true } : {}) };
  }

  /** What runs in the thread's terminal right now (stopped by a delete); empty when nothing does. */
  private async terminalProcesses(thread: Thread): Promise<DeleteProcess[]> {
    if (thread.unmanaged || !thread.tmuxWindow) return [];
    const win = await this.window(thread).catch((): WindowState => ({ kind: "missing" }));
    if (win.kind !== "running" || win.panePid === undefined) return [];
    const snap = await (this.deps.paneInspector ?? systemPaneInspector)(win.panePid).catch(() => undefined);
    if (!snap) return [];
    const idle = shellIdle(snap);
    return snap.processes
      .filter((p) => p.pid === snap.leader.pid || p.pgid === snap.leader.tpgid || isClaudeCommand(p.comm, p.args))
      .map((p) => {
        const what: DeleteProcess["what"] = isClaudeCommand(p.comm, p.args)
          ? "claude"
          : isShellName(p.comm)
            ? "shell"
            : "program";
        const command = what === "claude" ? "claude" : (p.args || p.comm).replace(/^-/, "").slice(0, 120);
        const foreground = !idle && p.pgid === snap.leader.tpgid;
        return { pid: p.pid, what, command, ...(foreground ? { foreground } : {}) };
      });
  }

  /** Runs fn; false if it threw CcxError("not_found") (already gone), true otherwise. */
  private async ignoreNotFound(fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      if (err instanceof CcxError && err.code === "not_found") return false;
      throw err;
    }
  }

  // -- branches (threads/branches.ts) -----------------------------------------------------------

  /** GET /v1/projects/:id/branches: local + remote branches, the default branch, a suggested new name. */
  async listProjectBranches(
    projectId: string,
    query: { q?: string; title?: string; limit?: number },
  ): Promise<ListBranchesResponse> {
    const project = this.requireProject(projectId);
    if (project.kind === "workspace") {
      throw new CcxError("bad_request", "workspace projects have no branches of their own (ADR 0003)");
    }
    await folderGate().require(project.repoPath);
    return listBranches(
      {
        git: this.git,
        worktrees: this.deps.worktrees,
        ...(this.deps.branchPrefix ? { prefix: this.deps.branchPrefix } : {}),
      },
      project,
      this.deps.store.listThreads({ projectId }),
      query,
    );
  }

  /** GET /v1/projects/:id/worktrees: the repo project's linked worktrees, read now. */
  async listProjectWorktrees(projectId: string): Promise<ListWorktreesResponse> {
    const project = this.requireProject(projectId);
    if (project.kind === "workspace")
      throw new CcxError("bad_request", "workspace projects have lanes (GET /v1/lanes)");
    await folderGate().require(project.repoPath);
    const worktrees = this.deps.projectWorktrees ? await this.deps.projectWorktrees.refresh(projectId) : [];
    return { projectId, worktrees };
  }

  /**
   * Read the branch checked out in the thread's worktree and record it (Thread.branch; a rename of the ccx branch
   * keeps ownership; detached → no branch). Publishes thread.updated when it changed. Never throws: a folder that is
   * gone or not accessible is left alone.
   */
  async syncBranch(threadId: string): Promise<Thread | undefined> {
    return this.locks.run(threadId, () => this.syncBranchLocked(threadId));
  }

  private async syncBranchLocked(threadId: string): Promise<Thread | undefined> {
    const thread = this.deps.store.getThread(threadId);
    const path = thread?.worktreePath;
    if (!thread || thread.unmanaged || !path) return thread;
    const project = this.deps.store.getProject(thread.projectId);
    if (!project || project.kind === "workspace") return thread;
    if (!folderGate().mayTouch(path) || !existsSync(path)) return thread;
    try {
      const read = headBranch(path);
      const branch = read === undefined ? (await this.git.head(path)).branch : read;
      const patch = await branchChange(
        this.git,
        project.repoPath,
        thread,
        this.deps.store.getBranchRecord(threadId),
        branch,
      );
      if (!patch) return thread;
      const updated = this.deps.store.updateThread(threadId, patch);
      this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
      return updated;
    } catch (err) {
      this.deps.log?.(`branch of ${threadId} not read`, err);
      return thread;
    }
  }

  /**
   * POST /v1/threads/:id/rename-branch (MCP rename_branch): `git branch -m` of the branch checked out in the thread's
   * own worktree. Never in the project folder (its branch is the user's). A ccx branch stays ccx's.
   */
  async renameBranch(threadId: string, name: string): Promise<Thread> {
    return this.locks.run(threadId, async () => {
      const thread = (await this.syncBranchLocked(threadId)) ?? this.requireThread(threadId);
      const project = this.requireProject(thread.projectId);
      const path = thread.worktreePath;
      if (project.kind === "workspace" || thread.unmanaged || !path || path === project.repoPath) {
        throw new CcxError("conflict", "this thread has no worktree of its own: its branch is not renamed by ccx");
      }
      const from = thread.branch;
      if (!from) throw new CcxError("conflict", "the worktree is on a detached HEAD: there is no branch to rename");
      const to = name.trim();
      if (!(await this.git.validBranchName(project.repoPath, to))) {
        throw new CcxError("bad_request", `invalid branch name "${name}"`);
      }
      if (to === from) return thread;
      if (await this.git.localBranchExists(project.repoPath, to)) {
        throw new CcxError("conflict", `branch ${to} already exists`);
      }
      await folderGate().require(path);
      await this.git.renameBranch(path, from, to);
      const owned = this.deps.store.getBranchRecord(threadId)?.branch === from;
      const updated = this.deps.store.updateThread(threadId, { branch: to, ...(owned ? { ownedBranch: to } : {}) });
      this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
      return updated;
    });
  }

  /**
   * POST /v1/threads/:id/move-worktree: rename the thread's worktree folder (`git worktree move`, same parent), e.g. to
   * match its branch. Only a worktree ccx created, only while nothing runs in the thread (no claude in its window, a
   * terminal tab idle at its shell prompt, not open in another terminal) and no other thread or lane uses it. The
   * conversation is resumed from the new folder by id (ADR 0001 D1: `claude --resume` finds a session from any folder;
   * no transcript is copied or moved). The ownership record is by thread, not by path: nothing else changes.
   */
  async moveWorktree(threadId: string, name?: string): Promise<MoveWorktreeResponse> {
    return this.locks.run(threadId, async () => {
      const thread = (await this.syncBranchLocked(threadId)) ?? this.requireThread(threadId);
      const project = this.requireProject(thread.projectId);
      const from = thread.worktreePath;
      if (project.kind === "workspace" || thread.unmanaged || !from || from === project.repoPath) {
        throw new CcxError("conflict", "this thread runs in the project folder: there is no worktree folder to rename");
      }
      if (!thread.ownsWorktree)
        throw new CcxError("conflict", "ccx did not create this folder, so it does not rename it");
      let folder: string;
      if (name !== undefined) {
        folder = name.trim();
        if (!isFolderName(folder)) {
          throw new CcxError(
            "bad_request",
            `"${name}" is not a folder name ccx uses (lowercase letters, digits, . _ -)`,
          );
        }
      } else {
        if (!thread.branch)
          throw new CcxError("bad_request", "the worktree is on a detached HEAD: give the folder a name");
        folder = folderNameForBranch(thread.branch);
      }
      const to = siblingPath(from, folder);
      if (to === from) return { thread, from, to, moved: false };
      const users = this.deps.store
        .listThreads({ projectId: project.id })
        .filter((t) => t.id !== threadId && (t.worktreePath === from || t.cwd === from));
      if (users.length > 0) {
        throw new CcxError("conflict", `"${users[0]?.title}" also works in this folder: it cannot be renamed now`);
      }
      if ((this.deps.lanes?.() ?? []).some((l) => l.worktreePath === from)) {
        throw new CcxError("conflict", "a workspace lane uses this folder: it cannot be renamed now");
      }
      if (thread.openElsewhere) {
        throw new CcxError("conflict", "the conversation is open in another terminal: quit it there first");
      }
      await folderGate().require(from);
      await folderGate().require(to);
      if (existsSync(to)) throw new CcxError("conflict", `a folder named ${folder} already exists there`);
      // Nothing may run in the folder: a claude would keep writing in a path that no longer exists.
      const win = await this.window(thread);
      if (win.kind === "running") {
        if (thread.kind !== "terminal") {
          throw new CcxError(
            "conflict",
            "Claude is running in this thread: quit it (/exit) first, then rename the folder",
          );
        }
        if (thread.claudeRunning) {
          throw new CcxError(
            "conflict",
            "Claude is running in this terminal: quit it (/exit) first, then rename the folder",
          );
        }
        if (!(await this.idleShell(win))) {
          throw new CcxError(
            "conflict",
            "a program is running in this terminal: quit it first, then rename the folder",
          );
        }
      }
      await this.deps.worktrees.move(project.repoPath, from, to);
      const updated = this.deps.store.updateThread(threadId, {
        worktreePath: to,
        ...(thread.cwd === from || !thread.cwd ? { cwd: to } : {}),
      });
      // The window's process still sits in the old path: a placeholder / dead pane is dropped (the next open starts
      // claude in the new folder, resuming the conversation); an idle terminal gets a fresh shell there.
      if (win.kind === "lazy" || win.kind === "legacy" || win.kind === "dead") {
        await this.deps.tmux.killWindow(thread.tmuxWindow).catch((err) => this.deps.log?.("kill window failed", err));
        if (updated.status === "idle" || updated.status === "working" || updated.status === "needs_input") {
          this.setStatus(threadId, "dormant");
        }
      } else if (win.kind === "running") {
        const spec = buildTerminalLaunch(this.launchCtx(), updated, {});
        await this.deps.tmux.respawnPane(win.paneId, spec, { kill: true });
        void this.storePaneRef(threadId, true).catch(() => undefined);
      }
      const current = this.requireThread(threadId);
      this.deps.bus.publish("thread.updated", { thread: current }, threadId);
      this.deps.audit?.write({ kind: "worktree.move", threadId, from, to });
      return { thread: current, from, to, moved: true };
    });
  }

  // -- synchronous updates ----------------------------------------------------------------------

  renameThread(threadId: string, title: string): Thread {
    return this.updateThread(threadId, { title });
  }

  setStatusNote(threadId: string, note: string | null): Thread {
    return this.updateThread(threadId, { statusNote: note });
  }

  updateThread(threadId: string, req: UpdateThreadRequest, by: ThreadIconSetBy = "user"): Thread {
    const before = this.requireThread(threadId);
    const patch: ThreadPatch = {};
    if (req.title !== undefined) {
      const title = singleLine(req.title);
      if (!title) throw new CcxError("bad_request", "title must not be empty");
      patch.title = title.slice(0, 200);
      // Named by a person (or by Claude's rename_thread): never retitled automatically again.
      if (before.titleSource !== "user") patch.titleSource = "user";
    }
    if (req.statusNote !== undefined)
      patch.statusNote = req.statusNote === null ? null : singleLine(req.statusNote).slice(0, 500) || null;
    // The user's choice wins over Claude's; the same choice again changes nothing.
    if (
      req.icon !== undefined &&
      !(by === "claude" && before.icon?.setBy === "user") &&
      (req.icon === null ? before.icon !== undefined : before.icon?.kind !== req.icon || before.icon.setBy !== by)
    ) {
      patch.icon = req.icon === null ? null : { kind: req.icon, setBy: by };
    }
    if (req.pinned !== undefined) patch.pinned = req.pinned;
    if ((req.read || req.done) && before.unread) patch.unread = null;
    if (req.done === true && before.status !== "done") patch.status = "done";
    // Q8: `done` is user-set; clearing it falls back to idle (or exited after a recorded exit). The pane
    // monitor corrects dormant/exited from tmux within seconds.
    if (req.done === false && before.status === "done")
      patch.status = before.exitCode !== undefined ? "exited" : "idle";
    if (req.parentThreadId !== undefined) Object.assign(patch, this.movePatch(before, req.parentThreadId));
    if (req.projectId !== undefined) Object.assign(patch, this.projectPatch(before, req.projectId));
    // Checked before anything changes: a group of the same project (null: ungrouped).
    if (req.groupId) this.groups.check(req.groupId, patch.projectId ?? before.projectId);
    const patched = Object.keys(patch).length > 0;
    if (!patched && req.groupId === undefined) {
      const alreadySo = [req.done, req.icon, req.read, req.projectId].some((v) => v !== undefined);
      if (alreadySo) return before;
      throw new CcxError("bad_request", "nothing to update");
    }
    // A move in the tree or to a group changes the group of other threads too (forks follow their root).
    const groupsBefore =
      req.groupId !== undefined || patch.parentThreadId !== undefined
        ? new Map(this.deps.store.listThreads({ projectId: before.projectId }).map((t) => [t.id, t.groupId]))
        : undefined;
    let thread = patched ? this.deps.store.updateThread(threadId, patch) : before;
    if (req.groupId !== undefined) {
      const moved = this.groups.move(threadId, req.groupId);
      thread = moved.find((t) => t.id === threadId) ?? thread;
      if (!patched && moved.length === 0) return before; // already there: nothing to publish
    }
    if (patch.status !== undefined) {
      this.deps.bus.publish(
        "thread.status",
        { threadId, status: thread.status, previousStatus: before.status },
        threadId,
      );
    }
    this.deps.bus.publish("thread.updated", { thread }, thread.id);
    // Reopened in the middle of a turn: the screen tells.
    if (patch.status === "idle" && (thread.kind !== "terminal" || thread.claudeRunning)) {
      this.deps.recheckTurn?.(threadId);
    }
    if (groupsBefore) {
      for (const other of this.deps.store.listThreads({ projectId: before.projectId })) {
        if (other.id !== threadId && groupsBefore.get(other.id) !== other.groupId) {
          this.deps.bus.publish("thread.updated", { thread: other }, other.id);
        }
      }
    }
    // A title set in ccx names the Claude session too (threads/session-title.ts); never for unmanaged threads' panes.
    if (patch.title !== undefined) void this.titleSync?.request(threadId, thread.title);
    return thread;
  }

  // -- session names (threads/session-title.ts) --------------------------------------------------

  /** Settles when the session-name work queued for a thread so far has run (tests). */
  syncSessionTitle(threadId: string): Promise<void> {
    return this.titleSync?.flush(threadId) ?? Promise.resolve();
  }

  /** A title line read from a thread's transcript (TranscriptPipeline → SessionTitleSink). */
  sessionTitled(t: IngestedTitle): void {
    this.titleSync?.ingest(t);
  }

  /**
   * Type `/rename <title>` into the thread's claude, only when it is the thread's own claude, idle at an empty prompt
   * (PromptInjector gates: status, pending permission, screen, foreground ownership). `busy`: claude runs but cannot
   * take it now; `absent`: no claude runs for the thread here (no window, placeholder, exited, a terminal tab's
   * shell). Never types into a shell or another program.
   */
  async deliverSessionTitle(threadId: string, title: string): Promise<TitleDelivery> {
    return this.locks.run(threadId, async () => {
      const thread = this.deps.store.getThread(threadId);
      if (!thread || thread.unmanaged) return "absent";
      const win = await this.window(thread);
      if (win.kind !== "running") return "absent";
      let claudeOwnsPane: (() => Promise<boolean>) | undefined;
      if (thread.kind === "terminal") {
        const pid = win.panePid;
        if (!thread.claudeRunning || pid === undefined) return "absent";
        const inspect = this.deps.paneInspector ?? systemPaneInspector;
        const snap = await inspect(pid).catch(() => undefined);
        if (!snap) return "busy";
        if (terminalClaudes(snap).length === 0) return "absent";
        const expected = thread.activeSessionId ? this.deps.claudePids?.(thread.activeSessionId) : undefined;
        const bound = boundClaude(snap, expected);
        // Suspended, or behind another job: later.
        if (bound === undefined) return "busy";
        claudeOwnsPane = async () => {
          const now = await inspect(pid).catch(() => undefined);
          return now !== undefined && foregroundClaudes(now).includes(bound);
        };
      }
      const permissionPending = (this.deps.pendingPermissions?.(threadId) ?? 0) > 0;
      if (!PROMPT_STATUSES.has(thread.status) || permissionPending) return "busy";
      try {
        await this.injector.inject(
          {
            threadId,
            paneId: win.paneId,
            status: thread.status,
            permissionPending,
            ...(claudeOwnsPane ? { claudeOwnsPane } : {}),
          },
          { text: `/rename ${title}`, asCommand: true },
        );
        return "sent";
      } catch (err) {
        if (err instanceof CcxError && err.code === "conflict") return "busy";
        throw err;
      }
    });
  }

  /**
   * True when no process may be writing the session's transcript: no claude of this thread runs, the session is not
   * open elsewhere, no live claude reported it through hooks, and no claude in its folder writes it or a session ccx
   * cannot tell (the same rule as Move into ccx), and it has been quiet for a few seconds.
   */
  async sessionWriterFree(threadId: string, sessionId: string): Promise<boolean> {
    const thread = this.deps.store.getThread(threadId);
    if (!thread || thread.openElsewhere) return false;
    if (!thread.unmanaged) {
      const win = await this.window(thread);
      if (win.kind === "running" && (thread.kind !== "terminal" || thread.claudeRunning)) return false;
    }
    if ((this.deps.claudePids?.(sessionId) ?? []).some(isAlive)) return false;
    const session = this.deps.store.getSession(sessionId);
    const age = transcriptAgeMs(session?.transcriptPath, this.deps.clock.now());
    if (age !== undefined && age < ADOPT_QUIET_MS) return false;
    const cwd = session?.cwd || thread.cwd || thread.worktreePath;
    if (!cwd) return false;
    // Unknown (the probe failed) is never "free".
    const writers = await (this.deps.claudeProbe ?? systemClaudeProbe).claudesIn(cwd).catch(() => undefined);
    return writers?.every((w) => writerVerdict(w, sessionId) === "other_session") === true;
  }

  /** A name Claude gave the thread's session: the thread's title, as a person's (never synced back). */
  applySessionTitle(threadId: string, raw: string): void {
    const thread = this.deps.store.getThread(threadId);
    const title = label(raw);
    if (!thread || !title || (thread.title === title && thread.titleSource === "user")) return;
    const updated = this.deps.store.updateThread(threadId, { title, titleSource: "user" });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
  }

  /**
   * Move in the tree (PATCH parentThreadId). null → top level, remembered as `userDetached` so fork auto-detection
   * never nests the thread again; a thread id → nested under it (same project, no cycle), `userDetached` cleared.
   * The fork history (kind, forkedFromThreadId, fork point) is unchanged.
   */
  private movePatch(thread: Thread, parentId: string | null): ThreadPatch {
    if (parentId === null) {
      if (thread.parentThreadId === undefined && thread.userDetached) return {};
      return { parentThreadId: null, userDetached: true };
    }
    if (parentId === thread.id) throw new CcxError("bad_request", "a thread cannot be nested under itself");
    const parent = this.deps.store.getThread(parentId);
    if (!parent) throw new CcxError("bad_request", `thread ${parentId} not found`);
    if (parent.projectId !== thread.projectId) {
      throw new CcxError("bad_request", `thread ${parentId} belongs to another project`);
    }
    for (let p: Thread | undefined = parent, hops = 0; p && hops < 10_000; hops++) {
      if (p.id === thread.id) {
        throw new CcxError("bad_request", `thread ${parentId} is nested under ${thread.id}: that would make a cycle`);
      }
      p = p.parentThreadId ? this.deps.store.getThread(p.parentThreadId) : undefined;
    }
    if (thread.parentThreadId === parentId && !thread.userDetached) return {};
    return { parentThreadId: parentId, userDetached: false };
  }

  setStatus(threadId: string, status: ThreadStatus): Thread {
    const before = this.requireThread(threadId);
    if (before.status === status) return before;
    const unread = unreadAfter(before, status, this.deps.clock.now());
    // Claude quit at the question whether to trust the folder.
    const asked = before.awaitingTrust === true && (status === "exited" || status === "dormant");
    const thread = this.deps.store.updateThread(threadId, {
      status,
      ...(unread !== undefined ? { unread } : {}),
      ...(asked ? { awaitingTrust: false } : {}),
    });
    this.deps.bus.publish("thread.status", { threadId, status, previousStatus: before.status }, threadId);
    if (unread !== undefined || asked) this.deps.bus.publish("thread.updated", { thread }, threadId);
    return thread;
  }

  /**
   * Claude finished a turn with this reply: unread until an app shows the thread (Thread.unread). `failed`: the turn
   * stopped at an API error or a usage limit, and `reply` is that error.
   */
  turnFinished(threadId: string, reply: string, at: number, failed = false): void {
    const before = this.deps.store.getThread(threadId);
    // An outside session is read in its own terminal.
    if (!before || before.unmanaged || before.status === "done") return;
    // The hook and the transcript both tell of one failure: once is enough.
    if (failed && before.unread?.failed) return;
    const text = lastLine(reply);
    const thread = this.deps.store.updateThread(threadId, {
      unread: { at, ...(text ? { text } : {}), ...(failed ? { failed: true } : {}) },
    });
    this.deps.bus.publish("thread.updated", { thread }, threadId);
  }

  sessionStarted(session: Session): Thread {
    const before = this.requireThread(session.threadId);
    // resume/compact re-announce a known session: keep its original start (sessionIds order).
    const prev = this.deps.store.getSession(session.id);
    const merged: Session = prev
      ? {
          ...session,
          startedAt: prev.startedAt,
          transcriptPath: session.transcriptPath || prev.transcriptPath,
          cwd: session.cwd || prev.cwd,
        }
      : session;
    const thread = this.deps.store.activateSession(merged);
    if (!prev || prev.threadId !== merged.threadId) {
      this.deps.bus.publish("session.started", { session: merged }, merged.threadId);
    }
    if (before.activeSessionId !== thread.activeSessionId || !prev) {
      this.deps.bus.publish("thread.updated", { thread }, thread.id);
    }
    return thread;
  }

  /**
   * Title of a new thread: the caller's (unless it is a placeholder such as "Terminal" or "New thread"), else one
   * from its first prompt, else the placeholder; automatic ones are unique within the project ("Terminal 2").
   */
  private initialTitle(
    projectId: string,
    terminal: boolean,
    requested: string | undefined,
    prompt: string | undefined,
  ): { title: string; titleSource: TitleSource } {
    const asked = label(requested);
    if (asked && !isPlaceholderTitle(asked)) return { title: asked, titleSource: "user" };
    const taken = projectTitles(this.deps.store, projectId);
    const fromPrompt = !terminal && prompt !== undefined ? promptTitle(prompt) : undefined;
    if (fromPrompt) return { title: uniqueTitle(fromPrompt, taken), titleSource: "prompt" };
    return { title: uniqueTitle(terminal ? TERMINAL_TITLE : DEFAULT_TITLE, taken), titleSource: "default" };
  }

  /**
   * An automatic title (never over a `user` one; unique within the project). `prompt`: the first prompt of a Claude
   * thread (only while it still has its placeholder) or of a claude in a terminal tab (over its job title). `job`: a
   * terminal tab's foreground job (titles/TitleMonitor). Publishes thread.updated when it changed.
   */
  autoTitle(threadId: string, raw: string, source: "prompt" | "job"): void {
    const thread = this.deps.store.getThread(threadId);
    if (!thread || thread.unmanaged || thread.titleSource === "user" || thread.titleSource === undefined) return;
    if (
      source === "prompt" &&
      !(thread.titleSource === "default" || (thread.kind === "terminal" && thread.titleSource === "job"))
    ) {
      return;
    }
    const wanted = label(raw);
    if (!wanted) return;
    const title = uniqueTitle(wanted, projectTitles(this.deps.store, thread.projectId, threadId));
    if (title === thread.title && thread.titleSource === source) return;
    const updated = this.deps.store.updateThread(threadId, { title, titleSource: source });
    this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
  }

  /**
   * UserPromptSubmit (a real prompt): the first one titles a thread that still has its placeholder. A status note
   * belongs to the work before it; the one that says the history is gone stays until this claude ends.
   */
  promptSubmitted(threadId: string, prompt: string): void {
    const note = this.deps.store.getThread(threadId)?.statusNote;
    if (note && note !== HISTORY_REMOVED_NOTE) {
      const updated = this.deps.store.updateThread(threadId, { statusNote: null });
      this.deps.bus.publish("thread.updated", { thread: updated }, threadId);
    }
    this.deps.prompted?.(threadId, prompt);
    const title = promptTitle(prompt);
    if (title) this.autoTitle(threadId, title, "prompt");
  }

  /** Workspace projects carry their child repos (observed by the lane scan). */
  private withChildRepos(p: Project): Project {
    const list = p.kind === "workspace" ? this.deps.childRepos?.(p.id) : undefined;
    return list ? { ...p, childRepos: list, childRepoCount: list.length } : p;
  }

  snapshot(): StateSnapshot {
    const state = this.deps.store.snapshot(this.deps.bus.lastSeq);
    const projects = state.projects.map((p) => this.withChildRepos(p));
    return {
      ...state,
      projects,
      statuslines: state.statuslines.map(statuslineForClients),
      ...(this.deps.lanes ? { lanes: this.deps.lanes() } : {}),
      ...(this.deps.projectWorktrees ? { worktrees: this.deps.projectWorktrees.list() } : {}),
      ...(this.deps.agents ? { availableAgents: this.deps.agents.current() } : {}),
      ...(this.deps.activities ? { activities: this.deps.activities() } : {}),
      ...(this.deps.pullRequests ? { pullRequests: this.deps.pullRequests() } : {}),
      ...(this.deps.waits ? { waits: this.deps.waits() } : {}),
      ...(this.deps.recovery?.() ? { recovery: this.deps.recovery() as RecoveryInfo } : {}),
    };
  }

  // -- auto-detected forks (transcripts/pipeline ForkThreadSink, Q2/D10) -----------------------

  forkDetected(info: DetectedFork): Thread | undefined {
    return this.forkSink.forkDetected(info);
  }

  forkPointResolved(threadId: string, point: { uuid: string; index?: number }): void {
    this.forkSink.forkPointResolved(threadId, point);
  }

  // -- helpers ----------------------------------------------------------------------------------

  private launchCtx(): LaunchContext {
    return typeof this.deps.launch === "function" ? this.deps.launch() : this.deps.launch;
  }

  private spec(thread: Thread, mode: LaunchMode, prompt: string | undefined): LaunchSpec {
    const name = this.titleSync?.launchName(thread, mode.kind !== "resume");
    return buildThreadLaunch(this.launchCtx(), thread, mode, prompt, name ? { name } : {});
  }

  private async currentBranch(repo: string): Promise<string> {
    const here = (await this.deps.worktrees.list(repo)).find((w) => sameDir(w.path, repo));
    return here?.branch ?? (await this.deps.worktrees.defaultBranch(repo));
  }

  /** Roll back a worktree made for a thread that could not be created (and its branch, when ccx created it). */
  private async discardWorktree(repo: string, path: string, branch: string | undefined): Promise<void> {
    await this.ignoreNotFound(() => this.deps.worktrees.remove(repo, path, { force: true }));
    if (branch) await this.ignoreNotFound(() => this.deps.worktrees.deleteBranch(repo, branch, { force: true }));
  }

  /** Thread with a tmux window: unmanaged sessions run outside ccx (Q6). */
  private requireManaged(id: string, what: string): Thread {
    const t = this.requireThread(id);
    if (t.unmanaged || !t.tmuxWindow) {
      throw new CcxError("conflict", `thread ${id} is an unmanaged session (started outside ccx): no ${what}`);
    }
    return t;
  }

  private requireThread(id: string): Thread {
    const t = this.deps.store.getThread(id);
    if (!t) throw new CcxError("not_found", `thread ${id} not found`);
    return t;
  }

  private requireProject(id: string): Project {
    const p = this.deps.store.getProject(id);
    if (!p) throw new CcxError("not_found", `project ${id} not found`);
    return p;
  }
}

/** DELETE /v1/threads/:id choices (DeleteThreadRequest); `force` (legacy) = all of them. */
export type DeleteThreadOptions = DeleteThreadChoices;

function unique(list: readonly string[]): string[] {
  return [...new Set(list)];
}

/** Thread ids ordered so every fork comes before its parent (post-order over the fork tree). */
export function deletionOrder(threads: readonly Thread[]): string[] {
  const ids = new Set(threads.map((t) => t.id));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const t of threads) {
    const parent = t.parentThreadId;
    if (parent && ids.has(parent) && parent !== t.id) {
      const list = children.get(parent) ?? [];
      list.push(t.id);
      children.set(parent, list);
    } else roots.push(t.id);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const c of children.get(id) ?? []) visit(c);
    out.push(id);
  };
  for (const r of roots) visit(r);
  for (const t of threads) visit(t.id); // cycles (never expected): still delete everything
  return out;
}

/** What only Claude Code can do here, said for people: installed apps offer it on every thread. */
function claudeOnly(thread: Thread, instead: string): void {
  if (thread.agent) throw new CcxError("conflict", `This is a Codex thread: ${instead}.`);
}

/** Why a prompt to a terminal tab was refused (nothing was typed). */
function promptRefusal(threadId: string, flagged: boolean, snap: PaneSnapshot | undefined): string {
  if (!flagged) return `no claude is running in terminal ${threadId}; start one with \`claude\``;
  if (!snap) return `cannot tell what runs in terminal ${threadId} right now; nothing was typed (try again)`;
  if (terminalClaudes(snap).length === 0)
    return `no claude is running in terminal ${threadId}; start one with \`claude\``;
  return `the claude of terminal ${threadId} is not its foreground job (suspended, or another program runs); bring it back with \`fg\``;
}

function quietError(ageMs: number): CcxError {
  return new CcxError(
    "conflict",
    `the session is still being written (${Math.round(ageMs / 1000)}s ago): quit it first (/exit), then move it`,
  );
}

/** Titles/names: single line, no control characters, at most 200 characters. */
function label(s: string | undefined): string {
  return s === undefined ? "" : singleLine(s).slice(0, 200).trim();
}

function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  if (!folderGate().mayTouch(a) || !folderGate().mayTouch(b)) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
