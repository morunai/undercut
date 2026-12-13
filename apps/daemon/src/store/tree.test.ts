import { expect, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { makeThread, T0 } from "./fixtures";
import { buildThreadTree, flattenThreadTree } from "./tree";

const t = (id: string, createdAt: number, over: Partial<Thread> = {}) =>
  makeThread({ id, createdAt: T0 + createdAt, ...over });

test("builds the fork forest; subtrees needing input sort first", () => {
  const threads = [
    t("thr_a", 1),
    t("thr_b", 2),
    t("thr_a1", 3, { parentThreadId: "thr_a", kind: "fork" }),
    t("thr_a2", 4, { parentThreadId: "thr_a", kind: "fork" }),
    t("thr_b1", 5, { parentThreadId: "thr_b", kind: "fork" }),
    t("thr_b1x", 6, { parentThreadId: "thr_b1", kind: "fork", status: "needs_input" }),
    t("thr_a2x", 7, { parentThreadId: "thr_a2", kind: "fork", status: "needs_input" }),
    t("thr_orphan", 0, { parentThreadId: "thr_gone", kind: "fork" }),
  ];
  const roots = buildThreadTree(threads);
  expect(roots.map((r) => [r.thread.id, r.needsInput])).toEqual([
    ["thr_a", true],
    ["thr_b", true],
    ["thr_orphan", false],
  ]);
  expect(flattenThreadTree(roots).map(({ thread, depth }) => `${depth}:${thread.id}`)).toEqual([
    "0:thr_a",
    "1:thr_a2",
    "2:thr_a2x",
    "1:thr_a1",
    "0:thr_b",
    "1:thr_b1",
    "2:thr_b1x",
    "0:thr_orphan",
  ]);
});

test("empty input and deep chains", () => {
  expect(buildThreadTree([])).toEqual([]);
  const chain = Array.from({ length: 5000 }, (_, i) =>
    t(`thr_${i}`, i, i === 0 ? {} : { parentThreadId: `thr_${i - 1}`, kind: "fork" }),
  );
  const flat = flattenThreadTree(buildThreadTree(chain));
  expect(flat).toHaveLength(5000);
  expect(flat.at(-1)?.depth).toBe(4999);
});
