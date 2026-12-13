import type { Project, Thread } from "@ccx/protocol";

export interface ThreadNode {
  thread: Thread;
  children: ThreadNode[];
  /** True if this thread or any descendant fork needs input. */
  needsInput: boolean;
}

export interface ProjectGroup {
  project: Project;
  roots: ThreadNode[];
  /** Number of threads in the project with status `needs_input`. */
  needsInputCount: number;
}

export interface FlatThreadRow {
  thread: Thread;
  /** 0 for top-level threads, +1 per fork level. */
  depth: number;
}

function compareNodes(a: ThreadNode, b: ThreadNode): number {
  if (a.needsInput !== b.needsInput) return a.needsInput ? -1 : 1;
  if (a.thread.pinned !== b.thread.pinned) return a.thread.pinned ? -1 : 1;
  const byCreated = a.thread.createdAt - b.thread.createdAt;
  return byCreated !== 0 ? byCreated : a.thread.id.localeCompare(b.thread.id);
}

/**
 * Builds the sidebar's Project → Thread → Fork tree (SPEC §5).
 *
 * - Forks nest under their parent thread, at any depth.
 * - Threads needing input float to the top of their sibling group. A subtree that contains a
 *   needs-input fork floats as a whole, so forks never get separated from their parent.
 * - Then pinned threads (patterns §4), then creation order, so the tree does not jump around while working.
 * - A fork whose parent is missing (deleted, or in another project) becomes a top-level row.
 */
export function buildProjectTree(projects: Project[], threads: Thread[]): ProjectGroup[] {
  const nodes = new Map<string, ThreadNode>();
  for (const t of threads) nodes.set(t.id, { thread: t, children: [], needsInput: false });

  const rootsByProject = new Map<string, ThreadNode[]>();
  for (const node of nodes.values()) {
    const { parentThreadId, projectId } = node.thread;
    const parent = parentThreadId ? nodes.get(parentThreadId) : undefined;
    if (parent && parent.thread.projectId === projectId && !createsCycle(node, parent, nodes)) {
      parent.children.push(node);
    } else {
      const list = rootsByProject.get(projectId) ?? [];
      list.push(node);
      rootsByProject.set(projectId, list);
    }
  }

  const finalize = (list: ThreadNode[]): ThreadNode[] => {
    for (const n of list) {
      n.children = finalize(n.children);
      n.needsInput = n.thread.status === "needs_input" || n.children.some((c) => c.needsInput);
    }
    return list.sort(compareNodes);
  };

  const orderedProjects = [...projects].sort((a, b) => Number(b.pinned) - Number(a.pinned));
  return orderedProjects.map((project) => ({
    project,
    roots: finalize(rootsByProject.get(project.id) ?? []),
    needsInputCount: threads.filter((t) => t.projectId === project.id && t.status === "needs_input").length,
  }));
}

/** Walks up from `parent`; true if `node` is already one of its ancestors (corrupt data guard). */
function createsCycle(node: ThreadNode, parent: ThreadNode, nodes: Map<string, ThreadNode>): boolean {
  const seen = new Set<string>();
  let cur: ThreadNode | undefined = parent;
  while (cur) {
    if (cur === node || seen.has(cur.thread.id)) return true;
    seen.add(cur.thread.id);
    cur = cur.thread.parentThreadId ? nodes.get(cur.thread.parentThreadId) : undefined;
  }
  return false;
}

/** Depth-first flattening for rendering. */
export function flattenTree(roots: ThreadNode[], depth = 0, out: FlatThreadRow[] = []): FlatThreadRow[] {
  for (const n of roots) {
    out.push({ thread: n.thread, depth });
    flattenTree(n.children, depth + 1, out);
  }
  return out;
}

export interface ForkOrigin {
  /** "branched from <parent>" */
  from: string;
  /** "msg #N", when the fork point is known. */
  at?: string;
}

/** Parts of the fork breadcrumb, so a narrow tab can truncate the parent title but keep "msg #N". */
export function forkOrigin(thread: Thread, threads: Thread[]): ForkOrigin | undefined {
  if (thread.kind !== "fork" && !thread.parentThreadId) return undefined;
  const parent = threads.find((t) => t.id === thread.parentThreadId);
  const from = `branched from ${parent ? parent.title : "deleted thread"}`;
  return thread.forkPointMessageIndex !== undefined ? { from, at: `msg #${thread.forkPointMessageIndex}` } : { from };
}

/** Breadcrumb for fork tabs: "branched from <parent> · msg #N". */
export function forkBreadcrumb(thread: Thread, threads: Thread[]): string | undefined {
  const o = forkOrigin(thread, threads);
  return o && (o.at ? `${o.from} · ${o.at}` : o.from);
}
