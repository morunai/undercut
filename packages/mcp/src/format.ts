import type { StateView } from "./daemon-api";
import { CcxError } from "./daemon-api";
import type { Project, Thread, ThreadStatus } from "./types";

const STATUS_LABEL: Record<ThreadStatus, string> = {
  working: "working",
  needs_input: "needs input",
  idle: "idle",
  exited: "exited",
  dormant: "dormant",
  done: "done",
  failed: "failed",
};

export function statusLabel(s: string): string {
  return (STATUS_LABEL as Record<string, string>)[s] ?? s;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Resolve a project reference given by Claude: exact id first, then
 * case-insensitive name, then the last path segment of repoPath.
 */
export function resolveProject(projects: Project[], ref: string): Project {
  const q = ref.trim();
  const byId = projects.find((p) => p.id === q);
  if (byId) return byId;

  const lower = q.toLowerCase();
  const tiers: ((p: Project) => boolean)[] = [
    (p) => p.name.toLowerCase() === lower,
    (p) => (p.repoPath ?? "").replace(/\/+$/, "").split("/").pop()?.toLowerCase() === lower,
  ];
  for (const match of tiers) {
    const hits = projects.filter(match);
    const [only] = hits;
    if (only && hits.length === 1) return only;
    if (hits.length > 1) {
      throw new CcxError(
        "not_found",
        `Project "${q}" is ambiguous; it matches: ${hits.map((p) => `${p.name} (id ${p.id})`).join(", ")}. Pass the id instead.`,
      );
    }
  }
  const known = projects.length
    ? projects.map((p) => `${p.name} (id ${p.id})`).join(", ")
    : "none — the daemon has no projects yet";
  throw new CcxError("not_found", `No ccx project matches "${q}". Known projects: ${known}.`);
}

/**
 * Render threads as a compact text tree, grouped by project, forks nested
 * under their parent with "↳". The calling thread is marked "← you".
 *
 *   my-app (id p1) — /Users/me/src/my-app
 *   - feat-auth [working] (id t1) ← you
 *     ↳ try Redis [idle] (id t2) · note: waiting on CI
 */
export function renderThreadTree(state: StateView, opts: { currentThreadId?: string; project?: Project } = {}): string {
  const projects = opts.project ? [opts.project] : state.projects;
  const projectIds = new Set(state.projects.map((p) => p.id));
  const lines: string[] = [];

  const renderProject = (title: string, threads: Thread[]) => {
    lines.push(title);
    if (threads.length === 0) {
      lines.push("  (no threads)");
      return;
    }
    const ids = new Set(threads.map((t) => t.id));
    const children = new Map<string, Thread[]>();
    const roots: Thread[] = [];
    for (const t of threads) {
      const parent = t.parentThreadId;
      if (parent && parent !== t.id && ids.has(parent)) {
        const list = children.get(parent) ?? [];
        list.push(t);
        children.set(parent, list);
      } else {
        roots.push(t);
      }
    }
    const seen = new Set<string>();
    const walk = (t: Thread, depth: number) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      const indent = "  ".repeat(depth + 1);
      const bullet = depth === 0 ? "-" : "↳";
      let line = `${indent}${bullet} ${oneLine(t.title || "(untitled)")} [${statusLabel(t.status)}] (id ${t.id})`;
      if (t.statusNote) line += ` · note: ${oneLine(t.statusNote)}`;
      if (t.pendingInput) line += ` · waiting: ${oneLine(t.pendingInput.text).slice(0, 120)}`;
      if (t.unread && t.status !== "working") line += " · not read yet";
      if (t.id === opts.currentThreadId) line += " ← you";
      lines.push(line);
      for (const c of children.get(t.id) ?? []) walk(c, depth + 1);
    };
    for (const r of roots) walk(r, 0);
    // Anything left is part of a parent cycle; still show it rather than drop it.
    for (const t of threads) walk(t, 0);
  };

  for (const p of projects) {
    renderProject(
      `${p.name} (id ${p.id})${p.repoPath ? ` — ${p.repoPath}` : ""}`,
      state.threads.filter((t) => t.projectId === p.id),
    );
  }

  if (!opts.project) {
    const orphans = state.threads.filter((t) => !projectIds.has(t.projectId));
    if (orphans.length) renderProject("(unknown project)", orphans);
  }

  if (lines.length === 0) return "No ccx projects or threads yet.";
  return lines.join("\n");
}

/** One-line description of a thread for tool results. */
export function describeThread(t: Thread): string {
  const parts = [`"${oneLine(t.title || "(untitled)")}" (id ${t.id})`];
  if (t.status) parts.push(`status ${statusLabel(t.status)}`);
  if (t.tmuxWindow) parts.push(`tmux window ${t.tmuxWindow}`);
  if (t.branch) parts.push(`branch ${t.branch}`);
  return parts.join(", ");
}
