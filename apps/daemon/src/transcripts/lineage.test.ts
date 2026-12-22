import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTranscriptText } from "./file";
import { DefaultForkDetector, forkPoint, forkPointIndex, overlapParent, pickExplicitParent } from "./lineage";
import { DefaultTranscriptNormalizer } from "./normalize";
import { DefaultTranscriptTailer } from "./tailer";
import { BG, BR, CL, F1, F2, FC, fixturePath, LSLUG, N1, N2, PARENT, projectsRoot } from "./test-helpers";

function detector(birth: Record<string, number> = {}, mayContain?: (path: string) => Promise<boolean>) {
  const root = projectsRoot();
  const tailer = new DefaultTranscriptTailer({
    projectsDir: root,
    store: { getThread: () => undefined, getSession: () => undefined },
    watch: false,
    pollIntervalMs: 0,
  });
  const all = () => readdirSync(root).flatMap((slug) => tailer.listProjectSessions(join(root, slug)));
  return new DefaultForkDetector({
    locate: (id) => tailer.locate(id),
    read: (p, sid) => tailer.cache.read(p, { sessionId: sid }),
    candidates: async () => all(),
    birthtime: (p) => {
      const sid = p.split("/").pop()?.replace(".jsonl", "") ?? "";
      return birth[sid];
    },
    ...(mayContain ? { mayContain } : {}),
  });
}

/** Parent oldest; forks in creation order (§8: parent 16:17:58 < child 16:20:04 < sibling 16:20:08). */
const BIRTH = {
  [PARENT]: 1000,
  [F1]: 2000,
  [F2]: 3000,
  [FC]: 4000,
  [BR]: 5000,
  [CL]: 6000,
  [BG]: 7000,
  [N1]: 8000,
  [N2]: 9000,
};

describe("D5.1 derived-from", () => {
  const d = detector(BIRTH);
  test("--fork-session from another worktree: parent P via fork, fork point = last shared line", async () => {
    expect(await d.detect(F1)).toEqual({
      method: "derived-from",
      parentSessionId: PARENT,
      via: "fork",
      forkPointMessageUuid: "p-s2",
      forkPointMessageIndex: 4,
    });
  });

  test("fork of a compacted fork: inherited compact entry ignored, most-derived id wins (§8 50ecbb25 case)", async () => {
    const r = await d.detect(FC);
    expect(r).toMatchObject({
      method: "derived-from",
      parentSessionId: F2,
      via: "fork",
      forkPointMessageUuid: "f2-a2",
    });
    // chain spliced through the compact boundary: f2-a2, f2-u2, f2-a1, f2-u1, p-a2, p-u2, p-a1, p-u1
    expect(r.forkPointMessageIndex).toBe(8);
  });

  test("/branch writes branch + fork: branch preferred", async () => {
    expect(await d.detect(BR)).toMatchObject({ parentSessionId: PARENT, via: "branch", forkPointMessageUuid: "p-s2" });
  });

  test("/clear lists inherited ancestors: immediate parent is the branch, via clear, no fork point", async () => {
    expect(await d.detect(CL)).toEqual({ method: "derived-from", parentSessionId: BR, via: "clear" });
  });

  test("TUI /fork background session", async () => {
    expect(await d.detect(BG)).toMatchObject({ parentSessionId: PARENT, via: "background" });
  });

  test("a compacted session's self compact entry names no parent", async () => {
    expect(await d.detect(F2)).toMatchObject({ parentSessionId: PARENT, via: "fork" });
  });

  test("root and unknown sessions", async () => {
    expect(await d.detect(PARENT)).toEqual({ method: "none" });
    expect(await d.detect("ffffffff-0000-4000-8000-000000000000")).toEqual({ method: "none" });
  });
});

describe("D5.2 uuid-overlap fallback", () => {
  test("sibling tie broken by file birth time", async () => {
    expect(await detector(BIRTH).detect(N1)).toEqual({
      method: "uuid-overlap",
      parentSessionId: PARENT,
      via: "fork",
      forkPointMessageUuid: "p-s2",
      forkPointMessageIndex: 4,
    });
  });

  test("no usable birth time: ambiguous, candidates listed instead of guessing", async () => {
    // Every sibling fork shares the same 5 uuids as the parent (§8 tie); none is a descendant of N1.
    expect(await detector({}).detect(N1)).toEqual({ method: "uuid-overlap", candidates: [PARENT, N2, BR, BG, F1, F2] });
  });

  test("a file born after the child is not even searched", async () => {
    const searched: string[] = [];
    const d = detector(BIRTH, async (p) => {
      searched.push(p.split("/").pop()?.replace(".jsonl", "") ?? "");
      return true;
    });
    expect(await d.detect(N1)).toMatchObject({ parentSessionId: PARENT });
    expect(searched).toContain(PARENT);
    expect(searched).not.toContain(N2);
  });

  test("a younger file is never the parent of an older one", async () => {
    expect(await detector(BIRTH).detect(PARENT)).toEqual({ method: "none" });
  });
});

describe("pure helpers", () => {
  test("pickExplicitParent ignores entry order", () => {
    const fcAncestors = new Map<string, Set<string>>([
      [PARENT, new Set()],
      [F2, new Set([PARENT])],
    ]);
    const a = pickExplicitParent(
      [
        { id: PARENT, via: "fork" },
        { id: F2, via: "compact" },
        { id: F2, via: "fork" },
      ],
      FC,
      (id) => fcAncestors.get(id),
    );
    const b = pickExplicitParent(
      [
        { id: F2, via: "fork" },
        { id: F2, via: "compact" },
        { id: PARENT, via: "fork" },
      ],
      FC,
      (id) => fcAncestors.get(id),
    );
    expect(a).toEqual({ parentSessionId: F2, via: "fork" });
    expect(b).toEqual(a as NonNullable<typeof a>);
  });

  test("pickExplicitParent drops self, subprocess and compact; undefined when nothing is left", () => {
    expect(
      pickExplicitParent(
        [
          { id: "self", via: "compact" },
          { id: "outer", via: "subprocess" },
          { id: "p", via: "compact" },
        ],
        "self",
        () => undefined,
      ),
    ).toBeUndefined();
  });

  test("pickExplicitParent: unknown ancestors fall back to the youngest file", () => {
    expect(
      pickExplicitParent(
        [
          { id: "old", via: "fork" },
          { id: "young", via: "fork" },
        ],
        "c",
        () => undefined,
        (id) => (id === "old" ? 1 : 2),
      ),
    ).toEqual({ parentSessionId: "young", via: "fork" });
  });

  const norm = new DefaultTranscriptNormalizer();
  const parse = (file: string, sid: string) =>
    parseTranscriptText(readFileSync(fixturePath(LSLUG, `${file}.jsonl`), "utf8"), file, { sessionId: sid }, norm);

  test("forkPoint of a fork that starts at the parent's compact boundary", () => {
    expect(forkPoint(parse(FC, FC), parse(F2, F2).uuids)).toBe("f2-a2");
  });

  test("forkPoint when the child has no own lines yet = last shared line", () => {
    const child = parseTranscriptText(
      `${JSON.stringify({ type: "user", uuid: "p-u1", message: { content: "x" } })}\n`,
      "c",
      { sessionId: "c" },
      norm,
    );
    expect(forkPoint(child, parse(PARENT, PARENT).uuids)).toBe("p-u1");
  });

  test("forkPointIndex counts user + assistant text along the chain", () => {
    const p = parse(PARENT, PARENT);
    expect(forkPointIndex(p, "p-u1")).toBe(1);
    expect(forkPointIndex(p, "p-s2")).toBe(4);
    expect(forkPointIndex(p, "p-a3")).toBe(6);
    expect(forkPointIndex(p, "nope")).toBeUndefined();
  });

  test("overlapParent excludes descendants named by derived-from", () => {
    const child = parse(PARENT, PARENT);
    const f1 = parseTranscriptText(
      readFileSync(fixturePath("-Users-USER-src-demo-wt-fork", `${F1}.jsonl`), "utf8"),
      "f1",
      { sessionId: F1 },
      norm,
    );
    expect(overlapParent(child, [{ sessionId: F1, parsed: f1 }])).toEqual({});
  });
});
