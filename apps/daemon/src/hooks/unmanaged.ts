/**
 * Principle 4 / Q6: sessions started outside ccx (plain terminal, TUI `/fork` background sessions) are
 * recorded as `unmanaged` threads of the registered project that contains their cwd. They are shown in
 * the app, read-only: no tmux window (tmuxWindow ""), no prompts, no phone permission cards in v1.
 */
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { Project, Thread } from "@ccx/protocol";
import { folderGate } from "../access";
import { checkoutOf } from "../git/common-dir";
import type { Clock, EventBus, IdProvider, Store, UnmanagedSessionInfo, UnmanagedSessions } from "../interfaces";
import { childRepoPaths } from "../lanes/scan";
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
    if (!dismissalLifted(store, info.sessionId, info.activityAt)) return undefined;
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

  /**
   * Registered project whose repo, or one of whose thread worktrees, contains cwd (deepest match wins). Also: a
   * workspace whose child repo (also a symlinked one, by its realpath) contains cwd, and a project whose repository
   * (or workspace child repo) is the main checkout of a linked worktree that contains cwd, wherever that worktree is
   * (`git worktree add ../repo-feature`, `<workspace>/.worktrees/…`).
   */
  private projectFor(cwd: string): Project | undefined {
    return projectForCwd(this.deps.store, cwd);
  }
}

/** Activity this close after a delete is the deleted claude dying (its last writes), not someone resuming it. */
export const DISMISS_GRACE_MS = 5_000;

/**
 * A session the user deleted stays hidden unless it showed activity after the deletion (resumed in another
 * terminal); then the dismissal is lifted. True when the session may be shown.
 */
export function dismissalLifted(
  store: Partial<Pick<Store, "sessionDismissedAt" | "undismissSession">>,
  sessionId: string,
  activityAt: number | undefined,
): boolean {
  const dismissedAt = store.sessionDismissedAt?.(sessionId);
  if (dismissedAt === undefined) return true;
  if (activityAt === undefined || activityAt <= dismissedAt + DISMISS_GRACE_MS) return false;
  store.undismissSession?.(sessionId);
  return true;
}

export function createUnmanagedSessions(deps: UnmanagedSessionsDeps): StoreUnmanagedSessions {
  return new StoreUnmanagedSessions(deps);
}

/** See StoreUnmanagedSessions.projectFor. */
export function projectForCwd(store: Pick<Store, "listProjects" | "listThreads">, cwd: string): Project | undefined {
  if (!cwd) return undefined;
  const paths = [cwd, real(cwd)];
  const main = checkoutOf(cwd)?.main;
  let best: { project: Project; depth: number } | undefined;
  const consider = (project: Project, root: string, depth = root.length) => {
    for (const r of new Set([root, real(root)])) {
      const hit = paths.some((p) => within(p, r)) || (main !== undefined && main === r);
      if (hit && (!best || depth > best.depth)) best = { project, depth };
    }
  };
  // Everything is in the home folder: the terminals there do not make it the project of every session.
  const projects = store.listProjects().filter((p) => !p.home);
  const byId = new Map(projects.map((p) => [p.id, p]));
  for (const p of projects) {
    consider(p, p.repoPath);
    // A workspace's child repos, where they really live (symlinks), count as the workspace (its depth).
    if (p.kind === "workspace") for (const c of childRepoPaths(p.repoPath)) consider(p, c.real, p.repoPath.length);
  }
  for (const t of store.listThreads({ unmanaged: false })) {
    const p = byId.get(t.projectId);
    if (p && t.worktreePath) consider(p, t.worktreePath);
  }
  return best?.project;
}
