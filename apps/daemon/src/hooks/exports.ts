/**
 * Stop exports (SPEC §4.2, ADR 0002 D21 / C20): the last assistant message of every turn goes to
 * `<worktree>/.ccx/exports/<threadId>/<ts>.md`.
 *
 * Before the first write into a worktree the exporter checks `git check-ignore .ccx/exports/probe`. If
 * the path is not ignored it appends `/.ccx/` to `$(git rev-parse --git-common-dir)/info/exclude` — local
 * to the clone, never committed; the user's `.gitignore` is never edited — and checks again. If the path
 * is still not ignored (not a git repo, read-only exclude, …), or the thread is unmanaged (a plain
 * terminal session in a repo ccx does not own), the export goes to `$CCX_HOME/exports/<projectId>/<threadId>/`.
 * Directories are created 0700 and files 0600.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Thread } from "@ccx/protocol";
import { folderGate } from "../access";

export const EXCLUDE_LINE = "/.ccx/";
/** Exports larger than this are truncated (the hook body is capped at 2 MiB anyway). */
export const EXPORT_MAX_CHARS = 1024 * 1024;

export interface StopExporter {
  /** Absolute path written, or undefined when nothing was written (empty message, error). */
  export(thread: Thread, message: string, at: number): Promise<string | undefined>;
}

export interface StopExporterOptions {
  /** Config.exportsDir (`$CCX_HOME/exports`). */
  fallbackDir: string;
  gitBin?: string;
  log?: (message: string, err?: unknown) => void;
}

interface GitResult {
  code: number;
  stdout: string;
}

async function git(bin: string, cwd: string, args: readonly string[]): Promise<GitResult> {
  const proc = Bun.spawn([bin, "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `2026-12-13T10-11-12-345Z` (no `:` so the name is portable). */
export function exportFileStem(at: number): string {
  return new Date(at).toISOString().replace(/[:.]/g, "-");
}

export function createStopExporter(opts: StopExporterOptions): StopExporter {
  const bin = opts.gitBin ?? "git";
  /** worktree → whether `.ccx/` is git-ignored there (computed once per daemon run). */
  const ignored = new Map<string, Promise<boolean>>();

  const isIgnored = async (wt: string) => (await git(bin, wt, ["check-ignore", "-q", ".ccx/exports/probe"])).code === 0;

  const ensureIgnored = async (wt: string): Promise<boolean> => {
    if (await isIgnored(wt)) return true;
    const common = await git(bin, wt, ["rev-parse", "--git-common-dir"]);
    if (common.code !== 0) return false;
    const dir = resolve(wt, common.stdout.trim());
    const exclude = join(dir, "info", "exclude");
    try {
      mkdirSync(join(dir, "info"), { recursive: true });
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      if (!current.split(/\r?\n/).includes(EXCLUDE_LINE)) {
        const sep = current === "" || current.endsWith("\n") ? "" : "\n";
        writeFileSync(exclude, `${current}${sep}${EXCLUDE_LINE}\n`);
      }
    } catch (err) {
      opts.log?.("could not update info/exclude; exporting to $CCX_HOME instead", err);
      return false;
    }
    return isIgnored(wt);
  };

  const write = (dir: string, at: number, body: string): string => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stem = exportFileStem(at);
    for (let i = 0; i < 1000; i++) {
      const path = join(dir, i === 0 ? `${stem}.md` : `${stem}-${i}.md`);
      try {
        writeFileSync(path, body, { mode: 0o600, flag: "wx" });
        return path;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    throw new Error(`too many exports at ${stem}`);
  };

  return {
    async export(thread, message, at) {
      if (message.trim() === "") return undefined;
      const text = message.length > EXPORT_MAX_CHARS ? message.slice(0, EXPORT_MAX_CHARS) : message;
      const body = text.endsWith("\n") ? text : `${text}\n`;
      const fallback = join(opts.fallbackDir, thread.projectId, thread.id);
      try {
        const wt = thread.worktreePath;
        // A macOS privacy folder not known to be accessible: export to $CCX_HOME (no fs work there).
        if (!thread.unmanaged && wt && folderGate().mayTouch(wt) && isDir(wt)) {
          let check = ignored.get(wt);
          if (!check) {
            check = ensureIgnored(wt).catch(() => false);
            ignored.set(wt, check);
          }
          if (await check) {
            try {
              return write(join(wt, ".ccx", "exports", thread.id), at, body);
            } catch (err) {
              opts.log?.("export into the worktree failed; using $CCX_HOME", err);
            }
          }
        }
        return write(fallback, at, body);
      } catch (err) {
        opts.log?.("stop export failed", err);
        return undefined;
      }
    },
  };
}
