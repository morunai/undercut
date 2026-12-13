#!/usr/bin/env bun
/**
 * Design-token codegen: packages/design/tokens.json → desktop CSS/TS and iOS Swift (+ AccentColor asset).
 *
 *   bun packages/design/scripts/gen.ts           regenerate in place
 *   bun packages/design/scripts/gen.ts --check   fail (exit 1) if any committed output is stale
 *
 * Root scripts: `bun run gen` / `bun run gen:check` run this after the protocol codegen.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { emitCss } from "../src/emit-css";
import { ASSET_CATALOG_CONTENTS, emitAccentColorset, emitSwift } from "../src/emit-swift";
import { emitStatusMap, emitTerminalTheme } from "../src/emit-ts";
import { checkStatusAliases, loadTokens, REPO_ROOT } from "../src/tokens";

export const OUTPUTS = {
  css: "apps/desktop/src/styles/tokens.css",
  terminalTheme: "apps/desktop/src/styles/terminal-theme.ts",
  statusMap: "apps/desktop/src/styles/status.ts",
  swift: "apps/ios/Ccx/Design/DesignTokens.swift",
  assetCatalog: "apps/ios/Ccx/Design/DesignTokens.xcassets/Contents.json",
  accentColor: "apps/ios/Ccx/Design/DesignTokens.xcassets/AccentColor.colorset/Contents.json",
} as const;

export function generate(): Record<string, string> {
  const set = loadTokens();
  checkStatusAliases(set);
  return {
    [OUTPUTS.css]: emitCss(set),
    [OUTPUTS.terminalTheme]: emitTerminalTheme(set),
    [OUTPUTS.statusMap]: emitStatusMap(set),
    [OUTPUTS.swift]: emitSwift(set),
    [OUTPUTS.assetCatalog]: ASSET_CATALOG_CONTENTS,
    [OUTPUTS.accentColor]: emitAccentColorset(set),
  };
}

/** Relative paths of outputs whose committed content differs from a fresh generation. */
export function staleOutputs(files = generate()): string[] {
  return Object.entries(files)
    .filter(([path, content]) => {
      const abs = join(REPO_ROOT, path);
      return !existsSync(abs) || readFileSync(abs, "utf8") !== content;
    })
    .map(([path]) => path);
}

if (import.meta.main) {
  const files = generate();
  if (process.argv.includes("--check")) {
    const stale = staleOutputs(files);
    if (stale.length) {
      console.error(`design tokens: generated files are stale, run \`bun run gen\`:\n  ${stale.join("\n  ")}`);
      process.exit(1);
    }
    console.log(`design tokens: ${Object.keys(files).length} generated files up to date`);
  } else {
    for (const [path, content] of Object.entries(files)) {
      const abs = join(REPO_ROOT, path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      console.log(`wrote ${relative(process.cwd(), abs)}`);
    }
  }
}
