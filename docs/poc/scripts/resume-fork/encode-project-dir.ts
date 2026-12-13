// encode-project-dir.ts — Claude Code 2.1.346 cwd -> ~/.claude/projects/<encoded> (verified empirically, see docs/poc/resume-fork.md)
// usage: bun encode-project-dir.ts <path>...
import { realpathSync } from "node:fs";

/** djb2 over UTF-16 code units, signed 32-bit, as used by Claude Code for long-path suffixes. */
function djb2(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

/** cwd must be the realpath (symlinks resolved, e.g. /tmp -> /private/tmp). */
export function encodeProjectDir(cwdRealpath: string): string {
  const s = cwdRealpath.replace(/[^a-zA-Z0-9]/g, "-"); // per UTF-16 code unit: emoji -> "--"
  if (s.length <= 200) return s;
  return `${s.slice(0, 200)}-${Math.abs(djb2(cwdRealpath)).toString(36)}`;
}

if (import.meta.main) {
  for (const p of process.argv.slice(2)) {
    let rp = p;
    try { rp = realpathSync(p); } catch {}
    console.log(encodeProjectDir(rp));
  }
}
