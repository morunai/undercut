import type { Event, Lane, PermissionDecision, Thread, TranscriptMessage } from "@ccx/protocol";
import { useSyncExternalStore } from "react";
import type { ConnectionState, DaemonClient, DaemonState } from "@/daemon/client";
import { applyEvent, emptyState } from "@/daemon/reduce";
import { isLaneId } from "@/lib/lanes";
import { buildProjectTree, flattenTree } from "@/lib/tree";

export type PaneIndex = 0 | 1;
export type BackgroundScope = "thread" | "all";

/**
 * View state only. The app holds nothing that matters (SPEC §4.6): losing this costs the user
 * their open tabs, never their threads.
 */
export interface UiState {
  /** Tab ids in tab order: thread ids, and lane ids for lane shells (ADR 0003, `isLaneId`). */
  openTabs: string[];
  /** Tab shown in each pane; pane 1 exists only while split. */
  panes: [string | null, string | null];
  split: boolean;
  focusedPane: PaneIndex;
  /** Selected subagent per thread, by `Agent.id` (null/absent = main). */
  selectedAgent: Record<string, string | null>;
  backgroundOpen: boolean;
  backgroundScope: BackgroundScope;
  collapsedProjects: string[];
  paletteOpen: boolean;
  /** "Add project" dialog (path input). The Tauri app uses the native folder picker instead. */
  addProjectOpen: boolean;
}

export interface AppState {
  daemon: DaemonState;
  loaded: boolean;
  connection: ConnectionState;
  /** Loaded subagent transcripts, keyed by Claude agent id (`Agent.agentId`). */
  transcripts: Record<string, TranscriptMessage[]>;
  /** Transcript fetches that failed, keyed by Claude agent id (the panel offers a retry). */
  transcriptErrors: Record<string, string>;
  /** Last failed command (new thread, fork, resume, trust), shown until dismissed. */
  commandError: { message: string; at: number } | null;
  /**
   * `lane.conflict` warnings by lane id: threads that touched the same lane worktree (ADR 0003). Events, not part
   * of the snapshot, so they are kept here; the UI shows one while two of its threads are still live.
   */
  laneConflicts: Record<string, string[]>;
  ui: UiState;
}

export interface AppStoreOptions {
  /** Native folder picker (Tauri app). Absent: "Add project" opens the path dialog. Resolves null on cancel. */
  pickFolder?: () => Promise<string | null>;
}

const initialUi = (): UiState => ({
  openTabs: [],
  panes: [null, null],
  split: false,
  focusedPane: 0,
  selectedAgent: {},
  backgroundOpen: true,
  backgroundScope: "thread",
  collapsedProjects: [],
  paletteOpen: false,
  addProjectOpen: false,
});

export class AppStore {
  private state: AppState;
  private readonly listeners = new Set<() => void>();
  private readonly cleanup: Array<() => void> = [];

  constructor(
    readonly client: DaemonClient,
    private readonly opts: AppStoreOptions = {},
  ) {
    this.state = {
      daemon: emptyState(),
      loaded: false,
      connection: client.connection(),
      transcripts: {},
      transcriptErrors: {},
      commandError: null,
      laneConflicts: {},
      ui: initialUi(),
    };
  }

  // ── Store plumbing ──────────────────────────────────────────────────────────

  getState = (): AppState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(update: (s: AppState) => AppState): void {
    this.state = update(this.state);
    for (const l of this.listeners) l();
  }

  private setUi(update: (ui: UiState) => Partial<UiState>): void {
    this.set((s) => ({ ...s, ui: { ...s.ui, ...update(s.ui) } }));
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.cleanup.push(this.client.subscribe((e) => this.onEvent(e)));
    this.cleanup.push(
      this.client.onConnectionChange((connection) => {
        const wasOpen = this.state.connection.status === "open";
        this.set((s) => ({ ...s, connection }));
        // Events may have been missed while disconnected: resync from a fresh snapshot.
        if (connection.status === "open" && !wasOpen) void this.load();
      }),
    );
    await this.load();
  }

  stop(): void {
    for (const c of this.cleanup.splice(0)) c();
  }

  private async load(): Promise<void> {
    try {
      const daemon = await this.client.getState();
      const first = !this.state.loaded;
      this.set((s) => ({ ...s, daemon, loaded: true }));
      if (first) this.openDefaultTabs();
      else this.dropMissingTabs();
      // Transcripts that failed while offline: try again now that the daemon answers.
      for (const agentId of Object.keys(this.state.transcriptErrors)) void this.loadTranscriptById(agentId);
    } catch (err) {
      this.set((s) => ({
        ...s,
        connection: { ...s.connection, status: "down", error: errorMessage(err) },
      }));
    }
  }

  /** First launch: open the first project's threads, in sidebar order. */
  private openDefaultTabs(): void {
    const [first] = buildProjectTree(this.state.daemon.projects, this.state.daemon.threads);
    if (!first) return;
    const ids = flattenTree(first.roots).map((r) => r.thread.id);
    this.setUi(() => ({ openTabs: ids, panes: [ids[0] ?? null, null], split: false, focusedPane: 0 }));
  }

  private dropMissingTabs(): void {
    const { threads, lanes } = this.state.daemon;
    const alive = new Set([...threads.map((t) => t.id), ...(lanes ?? []).map((l) => l.id)]);
    for (const id of this.state.ui.openTabs) if (!alive.has(id)) this.closeTab(id);
  }

  private onEvent(event: Event): void {
    this.set((s) => {
      let transcripts = s.transcripts;
      if (event.type === "transcript.appended" && event.payload.agentId) {
        const { agentId, messages } = event.payload;
        const existing = transcripts[agentId];
        // Only extend transcripts that were loaded; others are fetched on demand.
        if (existing) {
          const seen = new Set(existing.map((m) => m.uuid));
          const fresh = messages.filter((m) => !seen.has(m.uuid));
          if (fresh.length) transcripts = { ...transcripts, [agentId]: [...existing, ...fresh] };
        }
      }
      let laneConflicts = s.laneConflicts;
      if (event.type === "lane.conflict") {
        laneConflicts = { ...laneConflicts, [event.payload.lane.id]: [...event.payload.threadIds] };
      } else if (event.type === "lane.removed") {
        laneConflicts = omit(laneConflicts, event.payload.laneId);
      }
      return { ...s, daemon: applyEvent(s.daemon, event), transcripts, laneConflicts };
    });
    if (event.type === "thread.deleted") this.closeTab(event.payload.threadId);
    if (event.type === "lane.removed") this.closeTab(event.payload.laneId);
    if (event.type === "snapshot") this.dropMissingTabs();
  }

  // ── Derived ─────────────────────────────────────────────────────────────────

  /** Tab id (thread or lane) of the focused pane. */
  activeThreadId(): string | null {
    const { panes, focusedPane } = this.state.ui;
    return panes[focusedPane] ?? panes[0];
  }

  /** The focused pane's thread; undefined when it shows a lane shell. */
  activeThread(): Thread | undefined {
    const id = this.activeThreadId();
    return id && !isLaneId(id) ? this.state.daemon.threads.find((t) => t.id === id) : undefined;
  }

  lane(laneId: string): Lane | undefined {
    return this.state.daemon.lanes?.find((l) => l.id === laneId);
  }

  // ── Tabs & panes ────────────────────────────────────────────────────────────

  /** Opens a thread (or a lane shell, by lane id) in the focused pane or the split pane, adding a tab if needed. */
  openThread(threadId: string, opts: { inSplit?: boolean } = {}): void {
    this.setUi((ui) => {
      const openTabs = ui.openTabs.includes(threadId) ? ui.openTabs : [...ui.openTabs, threadId];
      if (opts.inSplit) {
        if (ui.panes[0] === threadId) return { openTabs, focusedPane: 0 };
        const panes: UiState["panes"] = [ui.panes[0] ?? threadId, threadId];
        return { openTabs, panes, split: true, focusedPane: 1 };
      }
      const panes: UiState["panes"] = [...ui.panes];
      // Already visible in the other pane: just focus it.
      const other: PaneIndex = ui.focusedPane === 0 ? 1 : 0;
      if (ui.split && panes[other] === threadId) return { openTabs, focusedPane: other };
      panes[ui.focusedPane] = threadId;
      return { openTabs, panes };
    });
  }

  closeTab(threadId: string): void {
    this.setUi((ui) => {
      const idx = ui.openTabs.indexOf(threadId);
      if (idx === -1) return {};
      const openTabs = ui.openTabs.filter((id) => id !== threadId);
      const shown = new Set(ui.panes.filter(Boolean));
      const fallback =
        openTabs
          .slice(Math.max(0, idx - 1))
          .concat(openTabs)
          .find((id) => !shown.has(id)) ?? null;
      let panes: UiState["panes"] = [...ui.panes];
      let { split, focusedPane } = ui;
      panes = panes.map((p) => (p === threadId ? fallback : p)) as UiState["panes"];
      if (split && (panes[1] === null || panes[0] === null || panes[0] === panes[1])) {
        // Collapse the split instead of showing an empty pane.
        panes = [panes[0] ?? panes[1], null];
        split = false;
        focusedPane = 0;
      }
      return { openTabs, panes, split, focusedPane };
    });
  }

  focusPane(pane: PaneIndex): void {
    if (pane === 1 && !this.state.ui.split) return;
    this.setUi(() => ({ focusedPane: pane }));
  }

  toggleSplit(): void {
    this.setUi((ui) => {
      if (ui.split) {
        const keep = ui.panes[ui.focusedPane] ?? ui.panes[0];
        return { split: false, panes: [keep, null], focusedPane: 0 };
      }
      const left = ui.panes[0];
      const candidates = [...ui.openTabs, ...this.state.daemon.threads.map((t) => t.id)];
      const right = candidates.find((id) => id !== left) ?? null;
      if (!left || !right) return {};
      const openTabs = ui.openTabs.includes(right) ? ui.openTabs : [...ui.openTabs, right];
      return { split: true, panes: [left, right], focusedPane: 1, openTabs };
    });
  }

  // ── Agents ──────────────────────────────────────────────────────────────────

  /** Select a subagent (by `Agent.id`) or main (`null`) in a thread's agent strip. */
  selectAgent(threadId: string, agentRowId: string | null): void {
    this.setUi((ui) => ({ selectedAgent: { ...ui.selectedAgent, [threadId]: agentRowId } }));
    const agent = this.state.daemon.agents.find((a) => a.id === agentRowId);
    if (agent?.agentId && !this.state.transcripts[agent.agentId]) void this.loadTranscriptById(agent.agentId);
  }

  /** (Re)load the transcript of a subagent by its Claude agent id. */
  async loadTranscriptById(agentId: string): Promise<void> {
    const agent = this.state.daemon.agents.find((a) => a.agentId === agentId);
    if (!agent) return;
    this.set((s) => ({ ...s, transcriptErrors: omit(s.transcriptErrors, agentId) }));
    try {
      const page = await this.client.getTranscript(agent.threadId, { agentId });
      this.set((s) => {
        // Merge with anything streamed in while the request was in flight.
        const streamed = s.transcripts[agentId] ?? [];
        const seen = new Set(page.messages.map((m) => m.uuid));
        return {
          ...s,
          transcripts: {
            ...s.transcripts,
            [agentId]: [...page.messages, ...streamed.filter((m) => !seen.has(m.uuid))],
          },
        };
      });
    } catch (err) {
      // Only surface the error if nothing is loaded yet; a stale-but-present transcript is still useful.
      if (this.state.transcripts[agentId]) return;
      this.set((s) => ({ ...s, transcriptErrors: { ...s.transcriptErrors, [agentId]: errorMessage(err) } }));
    }
  }

  // ── Panels ──────────────────────────────────────────────────────────────────

  toggleBackground(): void {
    this.setUi((ui) => ({ backgroundOpen: !ui.backgroundOpen }));
  }

  setBackgroundScope(scope: BackgroundScope): void {
    this.setUi(() => ({ backgroundScope: scope }));
  }

  toggleProject(projectId: string): void {
    this.setUi((ui) => ({
      collapsedProjects: ui.collapsedProjects.includes(projectId)
        ? ui.collapsedProjects.filter((id) => id !== projectId)
        : [...ui.collapsedProjects, projectId],
    }));
  }

  setPaletteOpen(open: boolean): void {
    this.setUi(() => ({ paletteOpen: open }));
  }

  setAddProjectOpen(open: boolean): void {
    this.setUi(() => ({ addProjectOpen: open }));
  }

  // ── Commands (go to the daemon) ─────────────────────────────────────────────

  // Every command reports failure through `commandError` and never rejects, so UI handlers can
  // fire-and-forget them without unhandled rejections.

  /** "Add project": the native folder picker in the app, else the path dialog. */
  async requestAddProject(): Promise<void> {
    const pick = this.opts.pickFolder;
    if (!pick) {
      this.setAddProjectOpen(true);
      return;
    }
    await this.command("Couldn't add the project", async () => {
      const path = await pick();
      if (path) await this.registerProject(path);
    });
  }

  /**
   * Registers a folder (`POST /v1/projects`): a git repository, or a workspace folder of repositories (the daemon
   * decides, ADR 0003). Resolves to an error message for the dialog, or null on success. Never rejects.
   */
  async addProject(path: string): Promise<string | null> {
    const trimmed = path.trim();
    if (!trimmed) return "Enter the folder's absolute path.";
    if (!trimmed.startsWith("/")) return "Use an absolute path (starting with /).";
    try {
      await this.registerProject(trimmed);
      this.setAddProjectOpen(false);
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  }

  private async registerProject(path: string): Promise<void> {
    const project = await this.client.createProject({ repoPath: path });
    // Make sure it is expanded and visible even if the event is late.
    this.set((s) => ({
      ...s,
      daemon: s.daemon.projects.some((p) => p.id === project.id)
        ? s.daemon
        : { ...s.daemon, projects: [...s.daemon.projects, project] },
      ui: { ...s.ui, collapsedProjects: s.ui.collapsedProjects.filter((id) => id !== project.id) },
    }));
  }

  /** A new thread runs claude in the project folder; `worktree` gives it its own git worktree and branch. */
  async createThread(projectId?: string, opts: { worktree?: boolean } = {}): Promise<void> {
    const activeId = this.activeThreadId();
    const activeProject =
      activeId && isLaneId(activeId) ? this.lane(activeId)?.projectId : this.activeThread()?.projectId;
    const pid = projectId ?? activeProject ?? this.state.daemon.projects[0]?.id;
    if (!pid) return;
    await this.command("Couldn't create a thread", async () => {
      const thread = await this.client.createThread({
        projectId: pid,
        ...(opts.worktree ? { worktree: true } : {}),
      });
      this.openThread(thread.id);
    });
  }

  /** Fork the focused thread; the fork opens in a new tab (nested under its parent in the sidebar). */
  async forkActive(): Promise<void> {
    const active = this.activeThread();
    if (active) await this.fork(active.id);
  }

  async fork(threadId: string): Promise<void> {
    await this.command("Couldn't fork the thread", async () => {
      const thread = await this.client.fork(threadId);
      this.openThread(thread.id);
    });
  }

  /** Open a lane's shell window (ADR 0003) in a tab, or in the split pane. */
  async openLaneShell(laneId: string, opts: { inSplit?: boolean } = {}): Promise<void> {
    await this.command("Couldn't open a shell in the lane", async () => {
      await this.client.openLaneShell(laneId);
      this.openThread(laneId, opts);
    });
  }

  /** Resume: restart an exited claude in its window (`POST /v1/threads/:id/open`). */
  async resumeThread(threadId: string): Promise<void> {
    await this.command("Couldn't resume the thread", () => this.client.openThread(threadId));
  }

  /** "Move into ccx". Returns the daemon's refusal (e.g. still running elsewhere) instead of a toast. */
  async adoptThread(threadId: string, force = false): Promise<string | undefined> {
    try {
      await this.client.adoptThread(threadId, force);
      return undefined;
    } catch (err) {
      return errorMessage(err);
    }
  }

  /** The human answers the folder-trust dialog (Q12: never automatic). */
  async trustThread(threadId: string): Promise<void> {
    await this.command("Couldn't trust the folder", () => this.client.trustThread(threadId));
  }

  async setPinned(threadId: string, pinned: boolean): Promise<void> {
    await this.command(`Couldn't ${pinned ? "pin" : "unpin"} the thread`, async () => {
      await this.client.updateThread(threadId, { pinned });
    });
  }

  /** Mark done (user-set only, Q8) or reopen. */
  async setDone(threadId: string, done: boolean): Promise<void> {
    await this.command(`Couldn't ${done ? "mark the thread done" : "reopen the thread"}`, async () => {
      await this.client.updateThread(threadId, { done });
    });
  }

  /** Decide a pending permission (bound to id + threadId + inputDigest). Not offered in the desktop UI (patterns §11). */
  async decidePermission(permissionId: string, decision: PermissionDecision): Promise<void> {
    const p = this.state.daemon.permissions.find((x) => x.id === permissionId);
    if (!p) return;
    await this.command(`Couldn't send "${decision}"`, async () => {
      await this.client.decidePermission(p, decision);
    });
  }

  dismissCommandError(): void {
    this.set((s) => ({ ...s, commandError: null }));
  }

  private async command(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.set((s) => ({ ...s, commandError: { message: `${what}: ${errorMessage(err)}`, at: Date.now() } }));
    }
  }

  reconnect(): void {
    this.client.reconnect();
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _, ...rest } = record;
  return rest;
}

export function useAppState(store: AppStore): AppState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
