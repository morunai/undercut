import type { Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { LaunchMode, LaunchSpec } from "../interfaces";
import { stripControl } from "../text";

export interface LaunchContext {
  /** Config.claudeBin (CCX_CLAUDE_BIN). */
  claudeBin: string;
  /** Config.daemonUrl, exported as CCX_DAEMON_URL for hooks and the MCP server. */
  daemonUrl: string;
  /** Config.home, exported as CCX_HOME so hooks can read the token file. */
  home: string;
}

/** Env every daemon-launched claude gets (SPEC §2). The token itself is never put in the env. */
export function launchEnv(ctx: LaunchContext, threadId: string): Record<string, string> {
  return { CCX_THREAD_ID: threadId, CCX_DAEMON_URL: ctx.daemonUrl, CCX_HOME: ctx.home };
}

/**
 * Largest initial prompt passed on the claude command line. tmux sends the whole command to its
 * server in one message (16 KiB on 3.x), so longer prompts must go through POST …/prompt later.
 */
export const MAX_LAUNCH_PROMPT_BYTES = 8 * 1024;

/**
 * argv for the real claude TUI (SPEC §4.1). An initial `prompt` is passed as claude's positional
 * argument, so the interactive TUI submits it itself once it is ready: no keystrokes are injected
 * into a starting TUI (which could be showing the folder-trust dialog, ADR 0001 Q12). A prompt
 * starting with "-" is preceded by "--" so it can never be parsed as an option. Control characters
 * other than tab/newline/CR are dropped (a NUL could not even be passed through argv).
 * TODO(M0): ADR 0001 Q10 policy for prompts starting with "/" or "!" (slash/shell commands).
 */
export function launchArgs(claudeBin: string, mode: LaunchMode, rawPrompt?: string): string[] {
  const argv = [claudeBin];
  const prompt = rawPrompt === undefined ? undefined : stripControl(rawPrompt);
  if (mode.kind === "resume") argv.push("--resume", mode.sessionId);
  if (mode.kind === "fork") argv.push("--resume", mode.sessionId, "--fork-session");
  if (prompt !== undefined && prompt !== "") {
    if (Buffer.byteLength(prompt) > MAX_LAUNCH_PROMPT_BYTES) {
      throw new CcxError("bad_request", `initial prompt exceeds ${MAX_LAUNCH_PROMPT_BYTES} bytes`);
    }
    if (prompt.startsWith("-")) argv.push("--");
    argv.push(prompt);
  }
  return argv;
}

/**
 * Inert command for a window recreated by recovery (SPEC §4.6 lazy resume): prints a note and
 * sleeps; claude is only started when the thread is opened. The thread id is passed as "$1",
 * never spliced into the script. TODO(M0): ADR 0001 §3.9 lazy-window mechanism.
 */
export function dormantCommand(threadId: string): string[] {
  return [
    "/bin/sh",
    "-c",
    'printf "ccx: thread %s is dormant; claude starts when it is opened (ccx thread open %s)\\n" "$1" "$1"; exec sleep 2147483647',
    "ccx-dormant",
    threadId,
  ];
}

/** pane_current_command of a dormant window (see dormantCommand). */
export const DORMANT_PROCESS = "sleep";

/**
 * Window spec for a thread's claude process.
 * TODO(M0): resume/fork across worktrees may need a different cwd or session-file handling
 * (see docs/adr/0001-poc.md); for now claude always runs in the thread's worktree.
 */
export function buildLaunch(
  ctx: LaunchContext,
  thread: Pick<Thread, "id" | "worktreePath">,
  mode: LaunchMode,
  prompt?: string,
): LaunchSpec {
  return { cwd: thread.worktreePath, env: launchEnv(ctx, thread.id), cmd: launchArgs(ctx.claudeBin, mode, prompt) };
}
