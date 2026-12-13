import { useSyncExternalStore } from "react";
import type { ConnectionState, DaemonClient } from "@/daemon/client";
import { applyEvent, emptyState } from "@/daemon/reduce";
import { buildProjectTree, flattenTree } from "@/lib/tree";
import type { DaemonEvent, DaemonState, NormalizedMessage, PermissionDecision } from "@/protocol/types";

export type PaneIndex = 0 | 1;
export type BackgroundScope = "thread" | "all";

/**
 * View state only. The app holds nothing that matters (SPEC §4.6): losing this costs the user
 * their open tabs, never their threads.
 */
export interface UiState {
  /** Thread ids, in tab order. */
  openTabs: string[];
  /** Thread shown in each pane; pane 1 exists only while split. */
  panes: [string | null, string | null];
  split: boolean;
  focusedPane: PaneIndex;
  /** Selected subagent per thread (null/absent = main). */
  selectedAgent: Record<string, string | null>;
  backgroundOpen: boolean;
  backgroundScope: BackgroundScope;
  collapsedProjects: string[];
  paletteOpen: boolean;
}

export interface AppState {
  daemon: DaemonState;
  loaded: boolean;
  connection: ConnectionState;
  /** Loaded subagent transcripts, keyed by agent id. */
  transcripts: Record<string, NormalizedMessage[]>;
  /** Transcript fetches that failed, keyed by agent id (the panel offers a retry). */
  transcriptErrors: Record<string, string>;
  /** Last failed command (new thread, fork, permission decision), shown until dismissed. */
  commandError: { message: string; at: number } | null;
  ui: UiState;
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
});

export class AppStore {
  private state: AppState;
  private readonly listeners = new Set<() => void>();
  private readonly cleanup: Array<() => void> = [];

  constructor(readonly client: DaemonClient) {
    this.state = {
      daemon: emptyState(),
      loaded: false,
      connection: client.connection(),
      transcripts: {},
      transcriptErrors: {},
      commandError: null,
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
      for (const agentId of Object.keys(this.state.transcriptErrors)) void this.loadTranscript(agentId);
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
    const alive = new Set(this.state.daemon.threads.map((t) => t.id));
    for (const id of this.state.ui.openTabs) if (!alive.has(id)) this.closeTab(id);
  }

  private onEvent(event: DaemonEvent): void {
    this.set((s) => {
      let transcripts = s.transcripts;
      if (event.type === "agent.message") {
        const { agentId, message } = event.payload;
        const existing = transcripts[agentId];
        // Only extend transcripts that were loaded; others are fetched on demand.
        if (existing && !existing.some((m) => m.uuid === message.uuid)) {
          transcripts = { ...transcripts, [agentId]: [...existing, message] };
        }
      }
      return { ...s, daemon: applyEvent(s.daemon, event), transcripts };
    });
    if (event.type === "thread.deleted") this.closeTab(event.threadId);
  }

  // ── Derived ─────────────────────────────────────────────────────────────────

  activeThreadId(): string | null {
    const { panes, focusedPane } = this.state.ui;
    return panes[focusedPane] ?? panes[0];
  }

  // ── Tabs & panes ────────────────────────────────────────────────────────────

  /** Opens a thread in the focused pane (or in the split pane), adding a tab if needed. */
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
      const fallback = openTabs.slice(Math.max(0, idx - 1)).concat(openTabs).find((id) => !shown.has(id)) ?? null;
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

  selectAgent(threadId: string, agentId: string | null): void {
    this.setUi((ui) => ({ selectedAgent: { ...ui.selectedAgent, [threadId]: agentId } }));
    if (agentId) void this.loadTranscript(agentId);
  }

  async loadTranscript(agentId: string): Promise<void> {
    this.set((s) => ({ ...s, transcriptErrors: omit(s.transcriptErrors, agentId) }));
    try {
      const messages = await this.client.getAgentTranscript(agentId);
      this.set((s) => {
        // Merge with anything streamed in while the request was in flight.
        const streamed = s.transcripts[agentId] ?? [];
        const seen = new Set(messages.map((m) => m.uuid));
        return { ...s, transcripts: { ...s.transcripts, [agentId]: [...messages, ...streamed.filter((m) => !seen.has(m.uuid))] } };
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

  // ── Commands (go to the daemon) ─────────────────────────────────────────────

  // Every command reports failure through `commandError` and never rejects, so UI handlers can
  // fire-and-forget them without unhandled rejections.

  async createThread(projectId?: string): Promise<void> {
    const active = this.state.daemon.threads.find((t) => t.id === this.activeThreadId());
    const pid = projectId ?? active?.projectId ?? this.state.daemon.projects[0]?.id;
    if (!pid) return;
    await this.command("Couldn't create a thread", async () => {
      const thread = await this.client.createThread({ projectId: pid });
      this.openThread(thread.id);
    });
  }

  async forkActive(): Promise<void> {
    const id = this.activeThreadId();
    if (!id) return;
    await this.command("Couldn't fork the thread", async () => {
      const thread = await this.client.fork(id);
      this.openThread(thread.id);
    });
  }

  async resolvePermission(permissionId: string, decision: PermissionDecision): Promise<void> {
    await this.command(`Couldn't send "${decision}"`, () => this.client.resolvePermission(permissionId, decision));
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
