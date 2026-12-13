// lineage.ts — fork / clear lineage of Claude Code 2.1.346 sessions (verified empirically, see docs/poc/resume-fork.md)
// usage: bun lineage.ts <session-id | path/to/session.jsonl>...
// Prints, per session: derived-from ancestry, immediate parent + how (fork|branch|clear|background|subprocess),
// and forkPointMessageUuid = last message uuid shared with the parent (the parent message the fork continues from).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";

const PROJECTS = join(homedir(), ".claude", "projects");
type Line = Record<string, any>;
type Derived = { id: string; via: string };

function readLines(file: string): Line[] {
  const out: Line[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try { out.push(JSON.parse(raw)); } catch { /* partial trailing line while CC is writing */ }
  }
  return out;
}

/** Resolve a session id to its jsonl. Mirrors CC: refuses ambiguous ids (same id in >1 project dir). */
export function findSessionFile(id: string): string | null {
  const hits: string[] = [];
  for (const d of readdirSync(PROJECTS)) {
    const f = join(PROJECTS, d, `${id}.jsonl`);
    if (existsSync(f)) hits.push(f);
  }
  if (hits.length > 1) console.error(`warning: ${id} exists in ${hits.length} project dirs:`, hits);
  return hits[0] ?? null;
}

/** Union of all `derived-from` records in the file (CC rewrites it several times; order is NOT stable). */
export function derivedFrom(lines: Line[]): Derived[] {
  const seen = new Map<string, Derived>();
  for (const l of lines) if (l.type === "derived-from")
    for (const s of l.sessions ?? []) seen.set(`${s.id}|${s.via}`, { id: s.id, via: s.via });
  return [...seen.values()];
}

/** Immediate parent = the most-derived ancestor: the entry that is not itself an ancestor of another listed entry. */
export function immediateParent(all: Derived[], selfId: string): Derived | null {
  // drop self-references (e.g. {via:"compact", id:<self>} is appended after /compact) and nested-subprocess markers
  const own = all.filter((d) => d.id !== selfId && d.via !== "subprocess");
  if (own.length === 0) return null;
  const ids = [...new Set(own.map((d) => d.id))];
  const ancestorsOf = (id: string): Set<string> => {
    const f = findSessionFile(id);
    return new Set(f ? derivedFrom(readLines(f)).map((d) => d.id) : []);
  };
  const cand = ids.length === 1 ? ids : ids.filter((id) => !ids.some((other) => other !== id && ancestorsOf(other).has(id)));
  const pick = cand[0] ?? ids[0];
  const entries = own.filter((d) => d.id === pick);
  return entries.find((d) => d.via === "branch") ?? entries[entries.length - 1]; // /branch also writes a "fork" entry
}

/** Fork point: walk the child's message lines in file order; the first line whose uuid is NOT in the parent
 *  gives parentUuid = last shared message. Works for compacted parents (child starts at compact_boundary)
 *  and for rewound parents (child only carries the active chain). */
export function forkPoint(child: Line[], parent: Line[]): string | null {
  const p = new Set(parent.filter((l) => l.uuid).map((l) => l.uuid));
  let last: string | null = null;
  for (const l of child) {
    if (!l.uuid) continue;
    if (p.has(l.uuid)) { last = l.uuid; continue; }
    return l.parentUuid ?? last;
  }
  return last; // child has no own messages yet
}

if (import.meta.main) {
  for (const arg of process.argv.slice(2)) {
    const file = arg.endsWith(".jsonl") ? arg : findSessionFile(arg);
    if (!file) { console.log(JSON.stringify({ arg, error: "not found" })); continue; }
    const lines = readLines(file);
    const df = derivedFrom(lines);
    const parent = immediateParent(df, basename(file, ".jsonl"));
    const branchMarker = lines.find((l) => l.forkedFrom)?.forkedFrom ?? null; // only /branch writes forkedFrom
    let fp: string | null = null, shared = 0;
    if (parent && parent.via !== "clear") {
      const pf = findSessionFile(parent.id);
      if (pf) {
        const pl = readLines(pf);
        fp = forkPoint(lines, pl);
        const ps = new Set(pl.filter((l) => l.uuid).map((l) => l.uuid));
        shared = lines.filter((l) => l.uuid && ps.has(l.uuid)).length;
      }
    }
    console.log(JSON.stringify({
      sessionId: basename(file, ".jsonl"), projectDir: basename(join(file, "..")),
      derivedFrom: df, parent, forkPointMessageUuid: fp, sharedMessageLines: shared,
      hasForkedFromMarkers: !!branchMarker,
      cwds: [...new Set(lines.filter((l) => l.cwd).map((l) => l.cwd))],
    }));
  }
}
