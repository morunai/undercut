/**
 * The hook scripts as text, embedded in whatever bundles this module (the self-contained `ccxd` binary has no
 * packages/hooks/bin on disk). `ensureHookScripts(dir)` writes them out (0755) so Claude Code can run them.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Bun text imports; TypeScript cannot type a file without a TS extension.
// @ts-expect-error -- text import of a shell script
import ccxHook from "../bin/ccx-hook" with { type: "text" };
// @ts-expect-error -- text import of a shell script
import ccxPermissionHook from "../bin/ccx-permission-hook" with { type: "text" };
// @ts-expect-error -- text import of a perl script
import ccxRelay from "../bin/ccx-relay" with { type: "text" };
// @ts-expect-error -- text import of a shell script
import ccxStatusline from "../bin/ccx-statusline" with { type: "text" };

export const HOOK_SCRIPTS: Readonly<Record<string, string>> = {
  "ccx-hook": ccxHook as string,
  "ccx-permission-hook": ccxPermissionHook as string,
  "ccx-relay": ccxRelay as string,
  "ccx-statusline": ccxStatusline as string,
};

/** True when running inside a `bun build --compile` binary (its modules live in the /$bunfs virtual tree). */
export function isCompiledBinary(): boolean {
  return import.meta.dir.startsWith("/$bunfs") || import.meta.dir.startsWith("B:\\~BUN");
}

/** Write every hook script into `dir` (created 0755) when missing or different. Returns `dir`. */
export function ensureHookScripts(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const [name, text] of Object.entries(HOOK_SCRIPTS)) {
    const path = join(dir, name);
    let have: string | undefined;
    try {
      have = readFileSync(path, "utf8");
    } catch {
      have = undefined;
    }
    if (have !== text) {
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o755 });
      renameSync(tmp, path);
    }
    chmodSync(path, 0o755);
  }
  return dir;
}
