/**
 * Principle 4 / Q6: sessions started outside ccx (plain terminal, TUI `/fork` background sessions) are
 * recorded as `unmanaged` threads of the registered project that contains their cwd. They are shown in
 * the app, read-only: no tmux window (tmuxWindow ""), no prompts, no phone permission cards in v1.
 */
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { Project, Thread } from "@ccx/protocol";
import { folderGate } from "../access";
import type { Clock, EventBus, IdProvider, Store, UnmanagedSessionInfo, UnmanagedSessions } from "../interfaces";
import { singleLine } from "../text";

export interface UnmanagedSessionsDeps {
  store: Store;
  bus: EventBus;
  ids: IdProvider;
  clock: Clock;
}

const TITLE_MAX = 120;

/** Default title until a statusline `session_name` / transcript title arrives. */
export function unmanagedTitle(sessionId: string): string {
  return `Terminal session ${sessionId.slice(0, 8)}`;
}

function real(path: string): string {
  if (!folderGate().mayTouch(path)) return path; // macOS privacy folder not known to be accessible
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function within(child: string, parent: string): boolean {
  if (!parent) return false;
  const p = parent.endsWith(sep) ? parent.slice(0, -1) : parent;
  return child === p || child.startsWith(p + sep);
}

export class StoreUnmanagedSessions implements UnmanagedSessions {
  constructor(private readonly deps: UnmanagedSessionsDeps) {}

  adopt(info: UnmanagedSessionInfo): Thread | undefined {
    const { store } = this.deps;
    const known = store.getSession(info.sessionId);
    if (known) return store.getThread(known.threadId);
    const project = this.projectFor(info.cwd);
    if (!project) return undefined;
    const now = this.deps.clock.now();
    const title = info.title ? singleLine(info.title).slice(0, TITLE_MAX) : "";
    const thread = store.transaction(() => {
      const inserted = store.insertThread({
        id: this.deps.ids.newId("thread"),
        projectId: project.id,
        title: title || unmanagedTitle(info.sessionId),
        kind: "issue",
        cwd: info.cwd,
        worktreePath: info.cwd,
        tmuxWindow: "",
        status: "idle",
        sessionIds: [],
        pinned: false,
        unmanaged: true,
        createdAt: now,
        updatedAt: now,
      });
      store.upsertSession({
        id: info.sessionId,
        threadId: inserted.id,
        transcriptPath: info.transcriptPath ?? "",
        cwd: info.cwd,
        startedAt: info.at,
        source: "unknown",
      });
      return store.updateThread(inserted.id, { activeSessionId: info.sessionId });
    });
    this.deps.bus.publish("thread.created", { thread }, thread.id);
    const session = store.getSession(info.sessionId);
    if (session) this.deps.bus.publish("session.started", { session }, thread.id);
    return thread;
  }

  /** Registered project whose repo, or one of whose thread worktrees, contains cwd (deepest match wins). */
  private projectFor(cwd: string): Project | undefined {
    if (!cwd) return undefined;
    const paths = [cwd, real(cwd)];
    let best: { project: Project; depth: number } | undefined;
    const consider = (project: Project, root: string) => {
      for (const r of new Set([root, real(root)])) {
        if (paths.some((p) => within(p, r)) && (!best || r.length > best.depth)) best = { project, depth: r.length };
      }
    };
    const projects = this.deps.store.listProjects();
    const byId = new Map(projects.map((p) => [p.id, p]));
    for (const p of projects) consider(p, p.repoPath);
    for (const t of this.deps.store.listThreads({ unmanaged: false })) {
      const p = byId.get(t.projectId);
      if (p && t.worktreePath) consider(p, t.worktreePath);
    }
    return best?.project;
  }
}

export function createUnmanagedSessions(deps: UnmanagedSessionsDeps): StoreUnmanagedSessions {
  return new StoreUnmanagedSessions(deps);
}
