/** Human-readable rendering for `ccx` output: project/thread trees and one-line events. */
import type { Event, Lane, Project, StateSnapshot, Thread, ThreadStatus } from "@ccx/protocol";

export const STATUS_GLYPH: Readonly<Record<ThreadStatus, string>> = {
  working: "●",
  needs_input: "◆",
  idle: "○",
  exited: "■",
  dormant: "◌",
  done: "✓",
  failed: "✗",
};

/** needs_input first (it is waiting on the user), then working, idle/exited/dormant, failed, done. */
const STATUS_RANK: Readonly<Record<ThreadStatus, number>> = {
  needs_input: 0,
  working: 1,
  idle: 2,
  exited: 2,
  dormant: 2,
  failed: 3,
  done: 4,
};

function byAttention(a: Thread, b: Thread): number {
  return STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function byCreation(a: Thread, b: Thread): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function threadLine(t: Thread, depth: number): string {
  const indent = depth === 0 ? "  " : `  ${"  ".repeat(depth - 1)}↳ `;
  const note = t.statusNote ? `  — ${t.statusNote}` : "";
  return `${indent}${STATUS_GLYPH[t.status]} ${t.id}  ${t.status.padEnd(11)} ${t.title}${note}`;
}

/**
 * Fork tree of one project's threads. Roots (and threads whose parent is gone) are sorted by
 * attention; forks nest under their parent with `↳`, oldest first. Cycles are cut defensively.
 */
export function renderThreadTree(threads: readonly Thread[]): string[] {
  const ids = new Set(threads.map((t) => t.id));
  const children = new Map<string, Thread[]>();
  const roots: Thread[] = [];
  for (const t of threads) {
    if (t.parentThreadId && t.parentThreadId !== t.id && ids.has(t.parentThreadId)) {
      const list = children.get(t.parentThreadId) ?? [];
      list.push(t);
      children.set(t.parentThreadId, list);
    } else {
      roots.push(t);
    }
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  const walk = (t: Thread, depth: number) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    lines.push(threadLine(t, depth));
    for (const c of (children.get(t.id) ?? []).sort(byCreation)) walk(c, depth + 1);
  };
  for (const r of roots.sort(byAttention)) walk(r, 0);
  // Threads only reachable through a parent cycle: show them flat rather than dropping them.
  for (const t of [...threads].sort(byCreation)) walk(t, 0);
  return lines;
}

export function projectHeader(p: Project, threadCount: number): string {
  const n = `${threadCount} thread${threadCount === 1 ? "" : "s"}`;
  const kind = p.kind === "workspace" ? "  [workspace]" : "";
  return `${p.name}  ${p.id}  ${p.repoPath}${kind}  (${n})`;
}

/** `ccx lanes`: one line per lane (ADR 0003). */
export function laneLine(l: Lane): string {
  const repo = l.repo.split("/").pop() ?? l.repo;
  const dirty = l.dirty ? " *" : "";
  const base = l.base ? ` (from ${l.base})` : "";
  const owner = l.threadId ?? "unattributed";
  return `${l.id}  ${repo}  ${l.branch}${dirty}${base}  ${l.head.slice(0, 8)}  ${owner}\n  ${l.worktreePath}`;
}

/** `ccx thread list`: every project (or the given ones) with its thread tree. */
export function renderState(state: StateSnapshot, projects: readonly Project[] = state.projects): string[] {
  const lines: string[] = [];
  for (const p of projects) {
    const threads = state.threads.filter((t) => t.projectId === p.id);
    lines.push(projectHeader(p, threads.length));
    lines.push(...(threads.length ? renderThreadTree(threads) : ["  (no threads)"]));
  }
  if (!projects.length) lines.push("no projects — add one with `ccx project add <path>`");
  return lines;
}

function clock(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function eventDetail(e: Event): string {
  switch (e.type) {
    case "project.created":
    case "project.updated":
      return `${e.payload.project.name} ${e.payload.project.id} ${e.payload.project.repoPath}`;
    case "thread.created":
    case "thread.updated": {
      const t = e.payload.thread;
      const parent = t.parentThreadId ? ` fork of ${t.parentThreadId}` : "";
      return `"${t.title}" ${t.kind}${parent} [${t.status}]`;
    }
    case "thread.deleted":
      return "deleted";
    case "project.deleted":
      return `project ${e.payload.projectId} deleted`;
    case "pairing.requested":
      return `pairing request from "${e.payload.claim.deviceName}" (${e.payload.claim.peer.address})`;
    case "pairing.resolved":
      return `pairing request from "${e.payload.claim.deviceName}" ${e.payload.claim.status}`;
    case "device.revoked":
      return `device ${e.payload.deviceId} revoked`;
    case "recovery": {
      const r = e.payload.recovery;
      return `recovered (${r.reason}): ${r.windowsRecreated} window(s) rebuilt, ${r.stopped.length} stopped, ${r.resumable.filter((x) => x.resumed).length} resumed`;
    }
    case "thread.activity":
      return e.payload.activity?.text ?? "(cleared)";
    case "thread.pullRequests":
      return (
        e.payload.pullRequests
          .map((pr) => `${pr.repository}#${pr.number} ${pr.state}${pr.checks ? ` (checks ${pr.checks})` : ""}`)
          .join(", ") || "(no pull request)"
      );
    case "thread.waits":
      return e.payload.asked.map((a) => `"${a.title}" ${a.state}`).join(", ") || "(waits for no thread)";
    case "thread.status": {
      const p = e.payload;
      return `${p.previousStatus ?? "?"} → ${p.status} ${STATUS_GLYPH[p.status] ?? ""}`.trimEnd();
    }
    case "session.started":
      return `session ${e.payload.session.id} (${e.payload.session.source})`;
    case "agent.started":
    case "agent.ended":
      return `${e.payload.agent.kind} "${e.payload.agent.label}" ${e.payload.agent.status}`;
    case "statusline": {
      const s = e.payload.statusline;
      const parts = [s.model, s.costUsd === undefined ? undefined : `$${s.costUsd.toFixed(2)}`];
      if (s.contextPct !== undefined) parts.push(`ctx ${Math.round(s.contextPct)}%`);
      return parts.filter(Boolean).join(" ") || "update";
    }
    case "permission.requested":
    case "permission.resolved":
      return `${e.payload.permission.id} ${e.payload.permission.toolName} ${e.payload.permission.status}`;
    case "snapshot": {
      const s = e.payload.state;
      return `seq ${s.seq}: ${s.projects.length} projects, ${s.threads.length} threads`;
    }
    case "lane.updated":
      return `${e.payload.lane.id} ${e.payload.lane.branch} ${e.payload.lane.worktreePath}`;
    case "lane.removed":
      return `${e.payload.laneId} removed`;
    case "lane.conflict":
      return `warning: ${e.payload.threadIds.join(", ")} all work in ${e.payload.lane.worktreePath}`;
    default:
      return JSON.stringify((e as { payload?: unknown }).payload ?? {});
  }
}

function eventThreadId(e: Event): string | undefined {
  if (e.threadId) return e.threadId;
  if (e.type === "thread.created" || e.type === "thread.updated") return e.payload.thread.id;
  if (e.type === "thread.deleted" || e.type === "thread.status") return e.payload.threadId;
  return undefined;
}

/** `ccx watch` line: `HH:MM:SS  type  thread  detail`. Unknown event types still print. */
export function formatEvent(e: Event): string {
  return `${clock(e.ts)}  ${String(e.type).padEnd(20)} ${(eventThreadId(e) ?? "-").padEnd(30)} ${eventDetail(e)}`;
}
