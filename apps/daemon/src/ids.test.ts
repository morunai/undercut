import { describe, expect, test } from "bun:test";
import { ManualClock } from "./clock";
import { createIdProvider, createUlid, ID_PATTERN } from "./ids";

describe("ids", () => {
  test("prefixes per kind and matches ID_PATTERN", () => {
    const ids = createIdProvider();
    expect(ids.newId("project")).toMatch(/^prj_/);
    expect(ids.newId("thread")).toMatch(/^thr_/);
    expect(ids.newId("permission")).toMatch(/^prm_/);
    for (let i = 0; i < 100; i++) expect(ids.newId("thread")).toMatch(ID_PATTERN);
  });

  test("time prefix encodes the clock (ULID spec vector)", () => {
    const zero = () => new Uint8Array(16);
    const ulid = createUlid({ clock: new ManualClock(1469918176385), random: zero });
    expect(ulid()).toBe("01aryz6s410000000000000000");
  });

  test("monotonic and unique within one millisecond and across time", () => {
    const clock = new ManualClock(1_700_000_000_000);
    const ulid = createUlid({ clock });
    const out: string[] = [];
    for (let i = 0; i < 1000; i++) {
      if (i % 100 === 0) clock.advance(1);
      out.push(ulid());
    }
    expect(new Set(out).size).toBe(out.length);
    expect([...out].sort()).toEqual(out);
  });

  test("a clock going backwards never breaks ordering", () => {
    const clock = new ManualClock(2_000);
    const ulid = createUlid({ clock });
    const a = ulid();
    clock.set(1_000);
    const b = ulid();
    expect(b > a).toBe(true);
  });

  test("same-ms increment carries across digits", () => {
    const max = () => new Uint8Array(16).fill(31);
    const ulid = createUlid({ clock: new ManualClock(0), random: max });
    ulid();
    expect(() => ulid()).toThrow(/overflow/);
  });

  test("safe as a tmux window name", () => {
    const id = createIdProvider().newId("thread");
    expect(id).not.toMatch(/[:.\s]/);
  });
});
