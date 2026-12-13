import { describe, expect, test } from "bun:test";
import { generate, OUTPUTS, staleOutputs } from "../scripts/gen";
import { emitCss } from "../src/emit-css";
import { emitSwift } from "../src/emit-swift";
import {
  camel,
  checkStatusAliases,
  color,
  contrast,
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

const ratio = (fg: string, bg: string, under?: string) => {
  const base = parseHex(color(set, bg));
  const back = under ? over(parseHex(color(set, under)), base) : base;
  return contrast(over(parseHex(color(set, fg)), back), back);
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

  test("the inverse surface keeps tooltip text legible", () => {
    expect(ratio("color.text.inverse", "color.surface.inverse")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("generators", () => {
  test("CSS keeps aliases as var() and never maps space.* into Tailwind --spacing", () => {
    const css = emitCss(set);
    expect(css).toContain("--ccx-color-text-link: var(--ccx-color-accent-default);");
    expect(css).toContain("--background: var(--ccx-color-surface-base);");
    expect(css).not.toMatch(/--spacing-/);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("--breakpoint-compact: 768px;");
  });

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
