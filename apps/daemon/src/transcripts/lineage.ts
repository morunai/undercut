/**
 * Fork / clear lineage (ADR 0001 D5, D6 as amended by the §8 verification; replaces SPEC §4.3 per Q1).
 * Ported from docs/poc/scripts/resume-fork/lineage.ts with the two gaps fixed:
 *
 * D5.1 explicit record: union of all `derived-from` entries; drop self, `subprocess` and EVERY `compact`
 *      entry (a fork of a compacted session inherits `{parent, compact}`); immediate parent = the
 *      most-derived remaining id (not an ancestor of another listed id); its `via` by preference
 *      branch > fork > background > clear (not "last entry": entry order is not stable).
 * D5.2 fallback (no derived-from): candidates = sessions whose uuid set holds the child's first message
 *      uuid; most shared uuids wins; on a tie the earliest file birth time wins (a parent is older than
 *      its forks); still tied → no parent, `candidates` oldest first ("ambiguous").
 * D6   fork point = parentUuid of the first child line (file order) not in the parent's uuid set
 *      (= last shared message); "msg #N" = user + assistant_text lines on the parent's chain up to it.
 */
import { statSync } from "node:fs";
import type { SessionLineageVia } from "@ccx/protocol";
import type { ForkDetector, LineageResult } from "../interfaces";
import type { ParsedTranscript } from "./parsed";
import { WorkSlice } from "./slices";

/** D5.1 `via` preference for the chosen id (`/branch` writes both `branch` and `fork`). */
export const VIA_PREFERENCE: readonly SessionLineageVia[] = ["branch", "fork", "background", "clear"];
/** `via` values that never name a parent. */
export const IGNORED_VIAS: ReadonlySet<string> = new Set(["subprocess", "compact"]);

export interface ExplicitParent {
  parentSessionId: string;
  via?: SessionLineageVia;
}

/**
 * D5.1. `ancestorsOf(id)` returns the ids listed in that session's own derived-from (undefined when its
 * file is unknown); `birthtimeOf` breaks a residual multi-candidate tie towards the youngest file.
 */
export function pickExplicitParent(
  derived: readonly { id: string; via: string }[],
  selfId: string,
  ancestorsOf: (id: string) => ReadonlySet<string> | undefined,
  birthtimeOf: (id: string) => number | undefined = () => undefined,
): ExplicitParent | undefined {
  const own = derived.filter((d) => d.id !== selfId && !IGNORED_VIAS.has(d.via));
  if (own.length === 0) return undefined;
  const ids = [...new Set(own.map((d) => d.id))];
  let candidates = ids;
  if (ids.length > 1) {
    const ancestors = new Map(ids.map((id) => [id, ancestorsOf(id)]));
    candidates = ids.filter((id) => !ids.some((other) => other !== id && ancestors.get(other)?.has(id)));
    if (candidates.length === 0) candidates = ids;
    if (candidates.length > 1) {
      // Still several: the youngest file is the most derived. Unknown birth times sort last.
      candidates = [...candidates].sort((a, b) => (birthtimeOf(b) ?? -1) - (birthtimeOf(a) ?? -1));
    }
  }
  const pick = candidates[0] as string;
  const vias = new Set(own.filter((d) => d.id === pick).map((d) => d.via));
  const via = VIA_PREFERENCE.find((v) => vias.has(v));
  return via ? { parentSessionId: pick, via } : { parentSessionId: pick };
}

/** D6: last message shared with the parent, walking the child in file order. */
export function forkPoint(child: ParsedTranscript, parentUuids: ReadonlySet<string>): string | undefined {
  let last: string | undefined;
  for (const e of child.entries) {
    if (parentUuids.has(e.uuid)) {
      last = e.uuid;
      continue;
    }
    if (e.parentUuid && parentUuids.has(e.parentUuid)) return e.parentUuid;
    return last;
  }
  return last; // the child has no own lines yet
}

/**
 * D6 "msg #N": 1-based count of the parent's user and assistant-text lines on its chain up to and
 * including `uuid` (walking parentUuid, spliced through compact boundaries). undefined if absent.
 */
export function forkPointIndex(parent: ParsedTranscript, uuid: string): number | undefined {
  let cur = parent.byUuid.get(uuid);
  if (!cur) return undefined;
  let count = 0;
  const seen = new Set<string>();
  while (cur?.uuid && !seen.has(cur.uuid)) {
    seen.add(cur.uuid);
    if (cur.talk) count++;
    const next: string | undefined = cur.parentUuid ?? cur.logicalParentUuid;
    cur = next ? parent.byUuid.get(next) : undefined;
  }
  return count;
}

export interface OverlapCandidate {
  sessionId: string;
  parsed: ParsedTranscript;
  birthtime?: number;
}

export interface OverlapResult {
  parent?: OverlapCandidate;
  /** Unresolved tie, oldest first. */
  tied?: OverlapCandidate[];
}

const usable = (t: number | undefined): t is number => t !== undefined && Number.isFinite(t) && t > 0;

/** D5.2 over pre-loaded candidates. */
export function overlapParent(
  child: ParsedTranscript,
  candidates: readonly OverlapCandidate[],
  childBirthtime?: number,
): OverlapResult {
  const first = child.firstMessageUuid;
  if (!first) return {};
  const scored: { c: OverlapCandidate; shared: number }[] = [];
  for (const c of candidates) {
    if (c.sessionId === child.sessionId || !c.parsed.uuids.has(first)) continue;
    // A session derived from the child is its descendant, never its parent.
    if (c.parsed.derivedFrom.some((d) => d.id === child.sessionId)) continue;
    // A parent is always older than its forks.
    if (usable(childBirthtime) && usable(c.birthtime) && c.birthtime > childBirthtime) continue;
    let shared = 0;
    for (const u of child.uuids) if (c.parsed.uuids.has(u)) shared++;
    scored.push({ c, shared });
  }
  if (scored.length === 0) return {};
  const max = Math.max(...scored.map((s) => s.shared));
  const top = scored.filter((s) => s.shared === max).map((s) => s.c);
  if (top.length === 1) return { parent: top[0] as OverlapCandidate };
  const byAge = [...top].sort((a, b) => {
    const ab = usable(a.birthtime) ? a.birthtime : Number.POSITIVE_INFINITY;
    const bb = usable(b.birthtime) ? b.birthtime : Number.POSITIVE_INFINITY;
    return ab - bb || a.sessionId.localeCompare(b.sessionId);
  });
  const [oldest, second] = byAge as [OverlapCandidate, OverlapCandidate];
  // Every tied file needs a usable birth time, else nothing proves which one is older.
  if (byAge.every((c) => usable(c.birthtime)) && (oldest.birthtime as number) < (second.birthtime as number)) {
    return { parent: oldest };
  }
  return { tied: byAge };
}

/** File birth time (APFS records it; copied or restored files lose it; 0/undefined = unusable). */
export function fileBirthtime(path: string): number | undefined {
  try {
    const t = statSync(path).birthtimeMs;
    return usable(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

export interface ForkDetectorDeps {
  /** D2 locate (TranscriptTailer.locate). */
  locate(sessionId: string): Promise<string | undefined>;
  /** Cached whole-file parse. */
  read(path: string, sessionId: string): Promise<ParsedTranscript | undefined>;
  /**
   * D5.2 candidate main-session files for a child (default in the tailer: every main file in the
   * child's project dir plus the files of sessions the store knows).
   */
  candidates(childPath: string, childSessionId: string): Promise<{ sessionId: string; path: string }[]>;
  birthtime?(path: string): number | undefined;
  /** Cheap pre-filter before a full parse (e.g. raw text includes the uuid). `writtenAt`: the line's timestamp. */
  mayContain?(path: string, uuid: string, writtenAt?: number): Promise<boolean>;
}

export class DefaultForkDetector implements ForkDetector {
  private readonly birthtime: (path: string) => number | undefined;

  constructor(private readonly deps: ForkDetectorDeps) {
    this.birthtime = deps.birthtime ?? fileBirthtime;
  }

  async detect(sessionId: string): Promise<LineageResult> {
    const path = await this.deps.locate(sessionId);
    if (!path) return { method: "none" };
    const child = await this.deps.read(path, sessionId);
    if (!child) return { method: "none" };

    // D5.1
    const ancestors = new Map<string, ReadonlySet<string> | undefined>();
    const births = new Map<string, number | undefined>();
    const ids = [...new Set(child.derivedFrom.map((d) => d.id))].filter((id) => id !== sessionId);
    for (const id of ids) {
      const p = await this.deps.locate(id).catch(() => undefined);
      const parsed = p ? await this.deps.read(p, id) : undefined;
      ancestors.set(id, parsed ? new Set(parsed.derivedFrom.map((d) => d.id).filter((x) => x !== id)) : undefined);
      births.set(id, p ? this.birthtime(p) : undefined);
    }
    const explicit = pickExplicitParent(
      child.derivedFrom,
      sessionId,
      (id) => ancestors.get(id),
      (id) => births.get(id),
    );
    if (explicit) {
      const result: LineageResult = { method: "derived-from", parentSessionId: explicit.parentSessionId };
      if (explicit.via) result.via = explicit.via;
      if (explicit.via !== "clear") {
        const pp = await this.deps.locate(explicit.parentSessionId).catch(() => undefined);
        const parent = pp ? await this.deps.read(pp, explicit.parentSessionId) : undefined;
        if (parent) this.addForkPoint(result, child, parent);
      }
      return result;
    }

    // D5.2
    if (!child.firstMessageUuid) return { method: "none" };
    const loaded: OverlapCandidate[] = [];
    const born = this.birthtime(path);
    const slice = new WorkSlice();
    for (const c of await this.deps.candidates(path, sessionId)) {
      if (c.sessionId === sessionId || c.path === path) continue;
      await slice.pause();
      // A parent is always older than its forks: known without reading the file (overlapParent checks it too).
      const b = this.birthtime(c.path);
      if (usable(born) && usable(b) && b > born) continue;
      if (this.deps.mayContain && !(await this.deps.mayContain(c.path, child.firstMessageUuid, child.firstMessageTs))) {
        continue;
      }
      const parsed = await this.deps.read(c.path, c.sessionId);
      if (!parsed?.uuids.has(child.firstMessageUuid)) continue;
      loaded.push(
        b === undefined ? { sessionId: c.sessionId, parsed } : { sessionId: c.sessionId, parsed, birthtime: b },
      );
    }
    const r = overlapParent(child, loaded, born);
    if (r.parent) {
      const result: LineageResult = { method: "uuid-overlap", parentSessionId: r.parent.sessionId, via: "fork" };
      this.addForkPoint(result, child, r.parent.parsed);
      return result;
    }
    if (r.tied) return { method: "uuid-overlap", candidates: r.tied.map((c) => c.sessionId) };
    return { method: "none" };
  }

  private addForkPoint(result: LineageResult, child: ParsedTranscript, parent: ParsedTranscript): void {
    const fp = forkPoint(child, parent.uuids);
    if (!fp) return;
    result.forkPointMessageUuid = fp;
    const idx = forkPointIndex(parent, fp);
    if (idx !== undefined) result.forkPointMessageIndex = idx;
  }
}
