/** Pure helpers to turn a flat thread list into the Project → Thread → Fork tree (SPEC §0.5). */
import type { Thread } from "@ccx/protocol";

export interface ThreadNode {
  thread: Thread;
  children: ThreadNode[];
  /** true when this thread or any descendant is `needs_input`. */
  needsInput: boolean;
}

/** Siblings: subtrees that need input first, then creation order (createdAt, id). */
function compareNodes(a: ThreadNode, b: ThreadNode): number {
  if (a.needsInput !== b.needsInput) return a.needsInput ? -1 : 1;
  if (a.thread.createdAt !== b.thread.createdAt) return a.thread.createdAt - b.thread.createdAt;
  return a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0;
}

/**
 * Builds the fork forest. A thread whose parent is not in `threads` (other project, or deleted)
 * becomes a root, so nothing is ever hidden.
 */
export function buildThreadTree(threads: readonly Thread[]): ThreadNode[] {
  const nodes = new Map<string, ThreadNode>();
  for (const t of threads) nodes.set(t.id, { thread: t, children: [], needsInput: false });
  const roots: ThreadNode[] = [];
  for (const node of nodes.values()) {
    const parentId = node.thread.parentThreadId;
    const parent = parentId !== undefined && parentId !== node.thread.id ? nodes.get(parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  // Post-order: compute needsInput bottom-up, then sort siblings. Iterative to avoid deep recursion.
  const visit = (root: ThreadNode): void => {
    const stack: { node: ThreadNode; done: boolean }[] = [{ node: root, done: false }];
    const seen = new Set<ThreadNode>();
    while (stack.length > 0) {
      const top = stack.pop() as { node: ThreadNode; done: boolean };
      if (top.done) {
        top.node.children.sort(compareNodes);
        top.node.needsInput = top.node.thread.status === "needs_input" || top.node.children.some((c) => c.needsInput);
        continue;
      }
      if (seen.has(top.node)) continue;
      seen.add(top.node);
      stack.push({ node: top.node, done: true });
      for (const c of top.node.children) stack.push({ node: c, done: false });
    }
  };
  for (const r of roots) visit(r);
  roots.sort(compareNodes);
  return roots;
}

/** Depth-first flattening of a forest (parents before children), with depth for indentation. */
export function flattenThreadTree(roots: readonly ThreadNode[]): { thread: Thread; depth: number }[] {
  const out: { thread: Thread; depth: number }[] = [];
  const stack: { node: ThreadNode; depth: number }[] = roots.map((node) => ({ node, depth: 0 })).reverse();
  while (stack.length > 0) {
    const { node, depth } = stack.pop() as { node: ThreadNode; depth: number };
    out.push({ thread: node.thread, depth });
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i] as ThreadNode, depth: depth + 1 });
    }
  }
  return out;
}
