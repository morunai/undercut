import { expect, test } from "bun:test";
import { ManualClock, systemClock } from "./clock";

test("systemClock returns epoch ms", () => {
  const before = Date.now();
  const now = systemClock.now();
  expect(now).toBeGreaterThanOrEqual(before);
  expect(now).toBeLessThanOrEqual(Date.now());
});

test("ManualClock set/advance", () => {
  const c = new ManualClock(10);
  expect(c.now()).toBe(10);
  expect(c.advance(5)).toBe(15);
  c.set(3);
  expect(c.now()).toBe(3);
});
