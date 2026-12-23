import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generate, OUTPUTS, staleOutputs } from "../scripts/gen";
import { emitSwift } from "../src/emit-swift";
import {
  camel,
  checkStatusAliases,
  color,
  contrast,
  iosColor,
  loadTokens,
  over,
  parseHex,
  protocolStatusEnums,
  statusKeys,
  tokensUnder,
} from "../src/tokens";

const set = loadTokens();

/** Surfaces text sits on (README: "text.* must stay at or above 4.5:1 on every surface.*"). */
const SURFACES = ["terminal", "base", "sidebar", "panel", "raised"].map((s) => `color.surface.${s}`);

const ratio = (fg: string, bg: string, under?: string, of = color) => {
  const base = parseHex(of(set, bg));
  const back = under ? over(parseHex(of(set, under)), base) : base;
  return contrast(over(parseHex(of(set, fg)), back), back);
};

describe("tokens.json", () => {
  test("every alias resolves and keys are kebab-case", () => {
    expect(set.tokens.length).toBeGreaterThan(200);
  });

  test("status aliases cover every protocol status enum value", () => {
    expect(() => checkStatusAliases(set)).not.toThrow();
    const enums = protocolStatusEnums();
    expect(Object.keys(set.statusAliases.thread).sort()).toEqual([...enums.thread].sort());
    expect(Object.keys(set.statusAliases.agent).sort()).toEqual([...enums.agent].sort());
    expect(Object.keys(set.statusAliases.permission).sort()).toEqual([...enums.permission].sort());
  });

  test("text tiers meet 4.5:1 on every surface (disabled and inverse excepted)", () => {
    for (const t of tokensUnder(set, "color.text")) {
      if (["disabled", "inverse"].includes(t.path[2] as string)) continue;
      for (const s of SURFACES) expect({ t: t.id, s, r: ratio(t.id, s) >= 4.5 }).toEqual({ t: t.id, s, r: true });
    }
  });

  test("status dots meet 3:1 and status fg on its tint meets 4.5:1 on every surface", () => {
    for (const key of statusKeys(set)) {
      for (const s of SURFACES) {
        expect(ratio(`color.status.${key}.dot`, s)).toBeGreaterThanOrEqual(3);
        expect(ratio(`color.status.${key}.fg`, s, `color.status.${key}.tint`)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("the accent is the only accent: working and links alias it", () => {
    expect(color(set, "color.text.link")).toBe(color(set, "color.accent.default"));
    expect(color(set, "color.border.focus")).toBe(color(set, "color.accent.default"));
    expect(color(set, "color.status.working.dot")).toBe(color(set, "color.accent.default"));
  });

  test("the group palette has a swatch and a text colour for every protocol ThreadGroupColor", () => {
    const schema = JSON.parse(
      readFileSync(join(import.meta.dir, "../../protocol/schema/project.schema.json"), "utf8"),
    ) as { $defs: { ThreadGroupColor: { enum: string[] } } };
    const names = [...new Set(tokensUnder(set, "color.group").map((t) => t.path[2]))];
    expect(names).toEqual(schema.$defs.ThreadGroupColor.enum);
    // The swatch is decoration (the name says it); the name itself must stay legible on every surface.
    for (const n of names) {
      for (const s of SURFACES) expect(ratio(`color.group.${n}.text`, s)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("the inverse surface keeps tooltip text legible", () => {
    expect(ratio("color.text.inverse", "color.surface.inverse")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("the iPhone palette", () => {
  test("text, status and group colours keep their contrast on the darker surfaces", () => {
    const low: string[] = [];
    const need = (min: number, fg: string, bg: string, under?: string) => {
      const r = ratio(fg, bg, under, iosColor);
      if (r < min) low.push(`${fg} on ${under ?? bg} (${bg}): ${r.toFixed(2)} < ${min}`);
    };
    const text = tokensUnder(set, "color.text").filter((t) => !["disabled", "inverse"].includes(t.path[2] as string));
    for (const s of [...SURFACES, "color.chat.composer", "color.chat.well"]) {
      for (const t of text) need(4.5, t.id, s);
      for (const key of statusKeys(set)) {
        need(3, `color.status.${key}.dot`, s);
        need(4.5, `color.status.${key}.fg`, s, `color.status.${key}.tint`);
      }
      need(3, "color.border.control", s);
    }
    need(4.5, "color.accent.on-accent", "color.accent.solid");
    need(4.5, "color.text.secondary", "color.chat.user-bubble");
    expect(low).toEqual([]);
  });

  test("working is Claude's terracotta, and a link does not look like it", () => {
    expect(iosColor(set, "color.status.working.dot")).toBe(iosColor(set, "color.chat.working"));
    expect(iosColor(set, "color.text.link")).not.toBe(iosColor(set, "color.accent.default"));
  });

  test("an alias follows its target's iPhone colour", () => {
    expect(iosColor(set, "color.border.focus")).toBe(iosColor(set, "color.accent.default"));
    expect(iosColor(set, "color.meter.critical")).toBe(iosColor(set, "color.status.failed.dot"));
    expect(iosColor(set, "color.surface.sunken")).toBe(iosColor(set, "color.surface.terminal"));
  });
});

describe("generators", () => {
  test("Swift maps every protocol status case and has no digit-leading identifiers", () => {
    const swift = emitSwift(set);
    const enums = protocolStatusEnums();
    for (const value of [...enums.thread, ...enums.agent, ...enums.permission]) {
      expect(swift).toContain(`case .${camel([value])}:`);
    }
    expect(swift).not.toMatch(/static (let|func) [0-9]/);
    expect(swift).not.toContain("ccxSurfaceScrim");
  });

  test("generation is deterministic", () => {
    expect(generate()).toEqual(generate());
    expect(Object.keys(generate()).sort()).toEqual(Object.values(OUTPUTS).sort());
  });

  test("committed outputs are up to date (run `bun run gen`)", () => {
    expect(staleOutputs()).toEqual([]);
  });
});
