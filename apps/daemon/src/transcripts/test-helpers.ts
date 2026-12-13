/** Shared helpers for transcripts/ and agents/ tests (synthetic fixtures under fixtures/transcripts). */
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tempDir } from "../testing";

export const FIXTURES = resolve(import.meta.dir, "../../../../fixtures/transcripts");
export const POC_FIXTURES = resolve(import.meta.dir, "../../../../fixtures/poc");

export const SLUG = "-Users-USER-src-demo";
export const LSLUG = "-Users-USER-src-demo-lineage";
export const WSLUG = "-Users-USER-src-demo-wt-fork";
export const ASLUG = "-Users-USER-src-demo-agents";
export const SUBSLUG = "-private-tmp-subagents-repo1";

export const BASIC = "b0000000-0000-4000-8000-000000000001";
export const COMPACT = "c0000000-0000-4000-8000-000000000001";
export const PARENT = "10000000-0000-4000-8000-000000000001";
export const F1 = "10000000-0000-4000-8000-0000000000f1";
export const F2 = "10000000-0000-4000-8000-0000000000f2";
export const FC = "10000000-0000-4000-8000-0000000000fc";
export const BR = "10000000-0000-4000-8000-0000000000b1";
export const CL = "10000000-0000-4000-8000-0000000000c1";
export const BG = "10000000-0000-4000-8000-0000000000bb";
export const N1 = "10000000-0000-4000-8000-0000000000a1";
export const N2 = "10000000-0000-4000-8000-0000000000a2";
export const AGENTS = "d0000000-0000-4000-8000-000000000001";
export const SUB = "875ea88d-a73a-4351-8f62-3773eebdff74";

/** Fresh temp projects root; `copy` = fixture-relative paths to copy in (default: everything). */
export function projectsRoot(copy?: string[]): string {
  const root = join(tempDir("projects-"), "projects");
  mkdirSync(root, { recursive: true });
  if (!copy) cpSync(join(FIXTURES, "projects"), root, { recursive: true });
  else {
    for (const rel of copy) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      cpSync(join(FIXTURES, "projects", rel), join(root, rel), { recursive: true });
    }
  }
  return root;
}

export function fixturePath(...parts: string[]): string {
  return join(FIXTURES, "projects", ...parts);
}

/**
 * Copy a tree by writing fresh files (cpSync may clone and keep the source's birth time, which the
 * tailer uses to tell "existed before start" from "created after start").
 */
export function freshCopy(src: string, dst: string): void {
  if (statSync(src).isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) freshCopy(join(src, name), join(dst, name));
  } else {
    writeFileSync(dst, readFileSync(src));
  }
}
