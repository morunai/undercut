/**
 * "Move into ccx": take over a session that ran outside ccx (a plain terminal, Warp, VS Code) by resuming it in a
 * ccx tmux window, in the folder it ran in, without a worktree.
 *
 * Two processes must never write the same session (both would append to one .jsonl). Before moving, every claude
 * CLI process whose current directory is that folder is classified by the session it writes:
 *
 * - its hooks reported the session for that pid (ccx's hooks: ccx-launched claude, or the global hooks the user
 *   opted into, "outside-session integration"), else
 * - its arguments name it (`--resume <id>`, `-r <id>`, `--session-id <id>`; with `--fork-session` only an explicit
 *   `--session-id`), else
 * - unknown: a bare `claude`, `claude -c` / `--continue` (continues the folder's latest session, which may well be
 *   this one), `claude -r` (picker), a fork without `--session-id`.
 *
 * The same session → always refused (take it over instead). Unknown → refused unless the user confirmed those exact
 * processes (pid + start time) as a different conversation, or `force` (legacy). A provably different session is
 * fine. The check runs again immediately before the window is launched. The transcript must also have been quiet for
 * a few seconds (skipped by take over, which just ended the writer).
 */
import { realpathSync, statSync } from "node:fs";
import type { AdoptWriter, ProcessIdentity } from "@ccx/protocol";
import { folderGate } from "../access";
import { CcxError } from "../errors";
import { appOf, type ProcessInfo, type ProcessLister, systemProcessLister, writtenSessionsInArgs } from "./elsewhere";
import { isClaudeCommand } from "./foreground";

/** A transcript written this recently is treated as live. */
export const ADOPT_QUIET_MS = 8_000;

/** A claude CLI process running in a folder, with what is known about the session it writes. */
export interface FolderClaude {
  pid: number;
  /** `ps -o lstart` start time (pid reuse); absent when the process table did not report it. */
  started?: string;
  /** The session it writes; absent = cannot tell. */
  sessionId?: string;
  evidence: "hook" | "args" | "none";
  args: string;
  tty?: string;
  app?: string;
}

export interface ClaudeProcessProbe {
  /** Claude CLI processes whose current directory is `cwd` (compared after resolving symlinks). */
  claudesIn(cwd: string): Promise<FolderClaude[]>;
}

/** pid → current directory (`lsof -a -d cwd -Fpn -p …`). */
export type CwdLookup = (pids: readonly number[]) => Promise<Map<number, string>>;

export const lsofCwds: CwdLookup = async (pids) => {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;
  try {
    const proc = Bun.spawn(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    let pid = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid > 0) out.set(pid, line.slice(1));
    }
  } catch {
    // lsof missing: nothing known (callers treat "no process seen" as no process, so the quiet check still guards).
  }
  return out;
};

/** A claude CLI process (also run by an interpreter, e.g. `node …/cli.js`, `/bin/sh …/claude`), not a helper. */
export function isFolderClaude(p: Pick<ProcessInfo, "comm" | "args">): boolean {
  if (!isClaudeCommand(p.comm, p.args)) return false;
  const first = p.args.split(/\s+/)[0] ?? "";
  if (first.includes(".app/")) return false; // Claude.app and its helpers
  return !/\b(bg-spare|bg-pty-host|daemon run|mcp serve)\b/.test(p.args);
}

/** The session a claude command line writes, when its arguments prove it. */
export function sessionFromArgs(args: string): string | undefined {
  const ids = [...new Set(writtenSessionsInArgs(args))];
  return ids.length === 1 ? ids[0] : undefined;
}

export interface ClaudeProbeOptions {
  processes?: ProcessLister;
  cwdOf?: CwdLookup;
  /** The session a process's hooks reported (ElsewhereTracker). */
  sessionOfPid?: (pid: number) => string | undefined;
}

function resolved(path: string): string {
  if (!folderGate().mayTouch(path)) return path;
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function createClaudeProbe(opts: ClaudeProbeOptions = {}): ClaudeProcessProbe {
  return {
    async claudesIn(cwd: string): Promise<FolderClaude[]> {
      const all = await (opts.processes ?? systemProcessLister).list();
      const claudes = all.filter(isFolderClaude);
      if (claudes.length === 0) return [];
      const cwds = await (opts.cwdOf ?? lsofCwds)(claudes.map((p) => p.pid));
      const want = new Set([cwd, resolved(cwd)]);
      const byPid = new Map(all.map((p) => [p.pid, p] as const));
      const out: FolderClaude[] = [];
      for (const p of claudes) {
        const dir = cwds.get(p.pid);
        if (dir === undefined || !(want.has(dir) || want.has(resolved(dir)))) continue;
        const hooked = opts.sessionOfPid?.(p.pid);
        const fromArgs = hooked ? undefined : sessionFromArgs(p.args);
        const sessionId = hooked ?? fromArgs;
        const app = appOf(p.pid, byPid);
        out.push({
          pid: p.pid,
          ...(p.started ? { started: p.started } : {}),
          ...(sessionId ? { sessionId } : {}),
          evidence: hooked ? "hook" : fromArgs ? "args" : "none",
          args: p.args,
          ...(p.tty ? { tty: p.tty } : {}),
          ...(app ? { app } : {}),
        });
      }
      return out;
    },
  };
}

export const systemClaudeProbe: ClaudeProcessProbe = createClaudeProbe();

/** What a writer means for moving `sessionId`. */
export function writerVerdict(w: FolderClaude, sessionId: string): AdoptWriter["verdict"] {
  if (w.sessionId === undefined) return "unknown_session";
  return w.sessionId === sessionId ? "same_session" : "other_session";
}

/** The command as shown to the user: the program's name and its flags (no long paths). */
export function shortCommand(args: string): string {
  const words = args.trim().split(/\s+/);
  const i = words.findIndex((w) => /(^|\/)(claude|fake-claude)$/.test(w) || /cli\.m?js$/.test(w));
  const rest = (i >= 0 ? words.slice(i + 1) : words.slice(1)).join(" ");
  return `claude${rest ? ` ${rest}` : ""}`.slice(0, 200);
}

export function toAdoptWriter(w: FolderClaude, sessionId: string): AdoptWriter {
  return {
    pid: w.pid,
    ...(w.started ? { started: w.started } : {}),
    ...(w.sessionId ? { sessionId: w.sessionId } : {}),
    evidence: w.evidence,
    command: shortCommand(w.args),
    ...(w.tty ? { tty: w.tty } : {}),
    ...(w.app ? { app: w.app } : {}),
    verdict: writerVerdict(w, sessionId),
  };
}

function where(w: FolderClaude): string {
  const place = [w.app, w.tty].filter(Boolean).join(" ");
  return `pid ${w.pid}, \`${shortCommand(w.args)}\`${place ? ` in ${place}` : ""}`;
}

/**
 * Throws CcxError("conflict") when moving `sessionId` from `cwd` could start a second writer. `confirm`: processes
 * the user confirmed as running another conversation (pid + start time, as AdoptWriter shows them).
 */
export function assertSingleWriter(
  writers: readonly FolderClaude[],
  sessionId: string,
  cwd: string,
  opts: { force?: boolean; confirm?: readonly ProcessIdentity[] } = {},
): void {
  const same = writers.filter((w) => writerVerdict(w, sessionId) === "same_session");
  if (same.length > 0) {
    throw new CcxError(
      "conflict",
      `this conversation is still open (${same.map(where).join("; ")}): take it over, or quit it there (/exit) first`,
    );
  }
  const unknown = writers.filter((w) => writerVerdict(w, sessionId) === "unknown_session");
  if (unknown.length === 0 || opts.force) return;
  const confirmed = new Set((opts.confirm ?? []).map((p) => `${p.pid}@${p.started}`));
  const pending = unknown.filter((w) => !w.started || !confirmed.has(`${w.pid}@${w.started}`));
  if (pending.length === 0) return;
  const changed = (opts.confirm ?? []).length > 0;
  throw new CcxError(
    "conflict",
    `${changed ? "the claude processes in this folder changed since you confirmed: " : ""}claude is running in ${cwd} ` +
      `(${pending.map(where).join("; ")}) and ccx cannot tell which conversation it writes. Quit it there (/exit), ` +
      "then move; if it is a different conversation, confirm that in the app",
  );
}

/** ms since the transcript was last written, or undefined when unknown. */
export function transcriptAgeMs(path: string | undefined, now: number): number | undefined {
  if (!path) return undefined;
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}
