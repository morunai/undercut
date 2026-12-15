/**
 * Thread groups (docs/api-changes-2026-12.md "Groups"): user-made, one level, per project.
 *
 * - The store keeps a thread's groupId equal to the group of the root of its tree (forks follow their root), so
 *   moving any thread moves its root's whole tree; every thread whose group changed gets thread.updated.
 * - `order` is dense (0..n-1 per project) and rewritten on create, move and delete; each group whose order changed
 *   gets group.updated.
 * - Names are single-line, unique per project ignoring case. Deleting a group never deletes a thread.
 * - A "Done" section is not a group: clients derive it from Thread.status.
 */
import type {
  CreateGroupRequest,
  DeleteGroupResponse,
  ListGroupsResponse,
  Thread,
  ThreadGroup,
  ThreadGroupColor,
  UpdateGroupRequest,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, EventBus, GroupPatch, IdProvider, Store } from "../interfaces";
import { singleLine } from "../text";

/** Palette order: a new group without a color takes the first one no other group of the project uses. */
export const GROUP_COLORS: readonly ThreadGroupColor[] = [
  "violet",
  "pink",
  "teal",
  "blue",
  "orange",
  "green",
  "yellow",
  "gray",
];

export const GROUP_NAME_MAX = 100;

export interface ThreadGroupsDeps {
  store: Store;
  bus: EventBus;
  ids: IdProvider;
  clock: Clock;
}

export class ThreadGroups {
  constructor(private readonly deps: ThreadGroupsDeps) {}

  list(projectId: string): ListGroupsResponse {
    this.requireProject(projectId);
    return { projectId, groups: this.deps.store.listGroups(projectId) };
  }

  create(projectId: string, req: CreateGroupRequest): ThreadGroup {
    this.requireProject(projectId);
    const existing = this.deps.store.listGroups(projectId);
    const name = this.uniqueName(projectId, req.name);
    const used = new Set(existing.map((g) => g.color));
    const color =
      req.color ??
      GROUP_COLORS.find((c) => !used.has(c)) ??
      (GROUP_COLORS[existing.length % GROUP_COLORS.length] as ThreadGroupColor);
    const group = this.deps.store.transaction(() => {
      const created = this.deps.store.insertGroup({
        id: this.deps.ids.newId("group"),
        projectId,
        name,
        color,
        order: existing.length,
        collapsed: false,
        createdAt: this.deps.clock.now(),
      });
      // Keep `order` dense even if an earlier state was not (the new group is last either way).
      this.deps.store.reorderGroups(projectId, [...existing.map((g) => g.id), created.id]);
      return this.requireGroup(created.id);
    });
    this.deps.bus.publish("group.created", { group });
    return group;
  }

  update(groupId: string, req: UpdateGroupRequest): ThreadGroup {
    const before = this.requireGroup(groupId);
    const patch: GroupPatch = {};
    if (req.name !== undefined) {
      const name = this.uniqueName(before.projectId, req.name, groupId);
      if (name !== before.name) patch.name = name;
    }
    if (req.color !== undefined && req.color !== before.color) patch.color = req.color;
    if (req.collapsed !== undefined && req.collapsed !== before.collapsed) patch.collapsed = req.collapsed;
    const changed = new Set<string>();
    this.deps.store.transaction(() => {
      if (Object.keys(patch).length > 0) {
        this.deps.store.updateGroup(groupId, patch);
        changed.add(groupId);
      }
      if (req.order !== undefined) {
        const others = this.deps.store.listGroups(before.projectId).filter((g) => g.id !== groupId);
        const at = Math.min(req.order, others.length);
        const ids = others.map((g) => g.id);
        ids.splice(at, 0, groupId);
        for (const g of this.deps.store.reorderGroups(before.projectId, ids)) changed.add(g.id);
      }
    });
    if (changed.size === 0) return before;
    // The moved / edited group first, then the ones that shifted, in their new order.
    const ordered = [groupId, ...this.deps.store.listGroups(before.projectId).map((g) => g.id)].filter(
      (id, i, all) => changed.has(id) && all.indexOf(id) === i,
    );
    for (const id of ordered) this.deps.bus.publish("group.updated", { group: this.requireGroup(id) });
    return this.requireGroup(groupId);
  }

  delete(groupId: string): DeleteGroupResponse {
    const group = this.requireGroup(groupId);
    const { threadIds, shifted } = this.deps.store.transaction(() => {
      const ids = this.deps.store.deleteGroup(groupId) ?? [];
      const rest = this.deps.store.listGroups(group.projectId).map((g) => g.id);
      return { threadIds: ids, shifted: this.deps.store.reorderGroups(group.projectId, rest) };
    });
    for (const id of threadIds) this.publishThread(id);
    this.deps.bus.publish("group.deleted", { groupId, projectId: group.projectId });
    for (const g of shifted) this.deps.bus.publish("group.updated", { group: g });
    return { groupId, projectId: group.projectId, threadIds };
  }

  /** A group id a thread of `projectId` may join (400 otherwise: unknown, or another project's). */
  check(groupId: string, projectId: string): void {
    const group = this.deps.store.getGroup(groupId);
    if (!group) throw new CcxError("bad_request", `group ${groupId} not found`);
    if (group.projectId !== projectId) {
      throw new CcxError("bad_request", `group ${groupId} belongs to another project`);
    }
  }

  /** Move the tree of `threadId` (its root and everything below) into `groupId`; returns the threads that changed. */
  move(threadId: string, groupId: string | null): Thread[] {
    const thread = this.deps.store.getThread(threadId);
    if (!thread) throw new CcxError("not_found", `thread ${threadId} not found`);
    if (groupId !== null) this.check(groupId, thread.projectId);
    return this.deps.store.setThreadGroup(threadId, groupId);
  }

  private publishThread(id: string): void {
    const thread = this.deps.store.getThread(id);
    if (thread) this.deps.bus.publish("thread.updated", { thread }, id);
  }

  /** Clean single-line name, not taken by another group of the project (ignoring case). */
  private uniqueName(projectId: string, raw: string, self?: string): string {
    const name = singleLine(raw).trim().slice(0, GROUP_NAME_MAX).trim();
    if (!name) throw new CcxError("bad_request", "group name must not be empty");
    const key = name.toLocaleLowerCase();
    const taken = this.deps.store
      .listGroups(projectId)
      .find((g) => g.id !== self && g.name.toLocaleLowerCase() === key);
    if (taken) throw new CcxError("conflict", `this project already has a group named "${taken.name}"`);
    return name;
  }

  private requireProject(id: string): void {
    if (!this.deps.store.getProject(id)) throw new CcxError("not_found", `project ${id} not found`);
  }

  private requireGroup(id: string): ThreadGroup {
    const g = this.deps.store.getGroup(id);
    if (!g) throw new CcxError("not_found", `group ${id} not found`);
    return g;
  }
}
