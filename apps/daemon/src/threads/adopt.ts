/**
 * "Move into ccx": take over a session that ran outside ccx (a plain terminal, Warp, VS Code) by resuming it in a
 * ccx tmux window, in the folder it ran in, without a worktree.
 *
 * Two processes must never resume the same session (both would append to one .jsonl), so adoption is refused while
 * a `claude` process still runs in that folder or the transcript was written in the last few seconds. `force` skips
 * the process check only (e.g. an unrelated claude in the same folder); the recent-write check always applies.
 */
import { statSync } from "node:fs";

/** A transcript written this recently is treated as live. */
export const ADOPT_QUIET_MS = 8_000;

export interface ClaudeProcessProbe {
  /** PIDs of `claude` CLI processes whose current directory is `cwd`. */
  claudesIn(cwd: string): Promise<number[]>;
}

/** macOS/Linux probe: `ps` for claude processes, `lsof` for their cwd. Never throws (returns [] on failure). */
export const systemClaudeProbe: ClaudeProcessProbe = {
  async claudesIn(cwd: string): Promise<number[]> {
    try {
      const ps = Bun.spawnSync(["ps", "-axo", "pid=,comm=,args="], { stdout: "pipe", stderr: "ignore" });
      const pids: number[] = [];
      for (const line of ps.stdout.toString().split("\n")) {
        const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const comm = m[2] as string;
        const args = m[3] as string;
        // The CLI shows up as `claude` (or as its version string, e.g. `2.1.346`, D28); skip helpers and the app.
        const isCli = /(^|\/)claude$/.test(comm) || /^\d+\.\d+\.\d+$/.test(comm);
        if (!isCli || /\b(bg-spare|bg-pty-host|daemon run|mcp)\b/.test(args)) continue;
        pids.push(Number(m[1]));
      }
      if (pids.length === 0) return [];
      const lsof = Bun.spawnSync(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], {
        stdout: "pipe",
        stderr: "ignore",
      });
      const hits: number[] = [];
      let pid = 0;
      for (const line of lsof.stdout.toString().split("\n")) {
        if (line.startsWith("p")) pid = Number(line.slice(1));
        else if (line.startsWith("n") && line.slice(1) === cwd) hits.push(pid);
      }
      return hits;
    } catch {
      return [];
    }
  },
};

/** ms since the transcript was last written, or undefined when unknown. */
export function transcriptAgeMs(path: string | undefined, now: number): number | undefined {
  if (!path) return undefined;
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}
