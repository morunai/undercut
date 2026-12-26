import { expect, test } from "bun:test";
import { ended } from "./ended";

/** Processes that end when they are killed, or not even then. */
function processes(stubborn: readonly number[], immortal: readonly number[] = []) {
  const living = new Set([...stubborn, ...immortal]);
  const killed: number[] = [];
  const kill = (pid: number) => {
    killed.push(pid);
    if (!immortal.includes(pid)) living.delete(pid);
  };
  return { killed, signals: { alive: (pid: number) => living.has(pid), kill } };
}

test("only what does not end by itself is killed, and what outlives that is said", async () => {
  const gone = processes([]);
  expect(await ended([1, 2], 50, gone.signals)).toBe(true);
  expect(gone.killed).toEqual([]);
  const one = processes([2]);
  expect(await ended([1, 2], 50, one.signals)).toBe(true);
  expect(one.killed).toEqual([2]);
  const stuck = processes([], [3]);
  expect(await ended([3], 10, stuck.signals)).toBe(false);
});
