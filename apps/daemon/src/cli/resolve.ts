/** Resolve user-typed project/thread references (id, unique id prefix, name/title, path). */
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Project, StateSnapshot, Thread, ThreadGroup } from "@ccx/protocol";
import { CliError } from "./errors";

/** Full daemon ids: `prj_`/`thr_` + 26-char lowercase ULID (src/ids.ts). */
export const FULL_THREAD_ID = /^thr_[0-9a-z]{26}$/;

/** Id prefixes must keep the kind tag and a few ULID chars, so "p" or "thr_" never match everything. */
const MIN_ID_PREFIX = 8;
function isIdPrefix(ref: string, tag: string): boolean {
  return ref.startsWith(tag) && ref.length >= MIN_ID_PREFIX;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function pickOne<T extends { id: string }>(what: string, ref: string, matches: T[], label: (x: T) => string): T {
  if (matches.length === 1) return matches[0] as T;
  if (matches.length > 1) {
    throw new CliError(`${what} "${ref}" is ambiguous: ${matches.map((m) => `${m.id} (${label(m)})`).join(", ")}`);
  }
  throw new CliError(`unknown ${what} "${ref}"`);
}

/** Exact id, exact name, repo path (relative to cwd), or unique id prefix. undefined when nothing matches. */
export function findProject(state: StateSnapshot, ref: string, cwd: string): Project | undefined {
  const byId = state.projects.find((p) => p.id === ref);
  if (byId) return byId;
  const byName = state.projects.filter((p) => p.name === ref);
  if (byName.length) return pickOne("project", ref, byName, (p) => p.repoPath);
  const abs = resolve(cwd, ref);
  const real = canonical(abs);
  const byPath = state.projects.filter((p) => p.repoPath === abs || canonical(p.repoPath) === real);
  if (byPath.length) return pickOne("project", ref, byPath, (p) => p.name);
  const byPrefix = isIdPrefix(ref, "prj_") ? state.projects.filter((p) => p.id.startsWith(ref)) : [];
  if (byPrefix.length) return pickOne("project", ref, byPrefix, (p) => p.name);
  return undefined;
}

export function requireProject(state: StateSnapshot, ref: string, cwd: string): Project {
  const p = findProject(state, ref, cwd);
  if (!p) throw new CliError(`unknown project "${ref}" (see \`ccx project list\`)`);
  return p;
}

/** Absolute path when `ref` names an existing directory, else undefined. */
export function existingDir(ref: string, cwd: string): string | undefined {
  const abs = resolve(cwd, ref);
  return existsSync(abs) && statSync(abs).isDirectory() ? abs : undefined;
}

/** Exact id, unique id prefix, or exact title. */
export function requireThread(state: StateSnapshot, ref: string): Thread {
  const byId = state.threads.find((t) => t.id === ref);
  if (byId) return byId;
  const byPrefix = isIdPrefix(ref, "thr_") ? state.threads.filter((t) => t.id.startsWith(ref)) : [];
  if (byPrefix.length) return pickOne("thread", ref, byPrefix, (t) => t.title);
  return pickOne(
    "thread",
    ref,
    state.threads.filter((t) => t.title === ref),
    (t) => t.title,
  );
}

/**
 * Exact id, unique id prefix (`grp_…`), or name ignoring case; within `projectId` when given. Names repeat across
 * projects: an ambiguous name asks for `--project`.
 */
export function requireGroup(state: StateSnapshot, ref: string, projectId?: string): ThreadGroup {
  const groups = (state.groups ?? []).filter((g) => projectId === undefined || g.projectId === projectId);
  const byId = groups.find((g) => g.id === ref);
  if (byId) return byId;
  const where = (g: ThreadGroup) => state.projects.find((p) => p.id === g.projectId)?.name ?? g.projectId;
  const byPrefix = isIdPrefix(ref, "grp_") ? groups.filter((g) => g.id.startsWith(ref)) : [];
  if (byPrefix.length) return pickOne("group", ref, byPrefix, where);
  const key = ref.toLocaleLowerCase();
  const byName = groups.filter((g) => g.name.toLocaleLowerCase() === key);
  if (byName.length > 1) {
    throw new CliError(
      `group "${ref}" is ambiguous: ${byName.map((g) => `${g.id} (${where(g)})`).join(", ")}; pass --project`,
    );
  }
  if (byName.length === 1) return byName[0] as ThreadGroup;
  throw new CliError(`unknown group "${ref}" (see \`ccx group ls\`)`);
}
