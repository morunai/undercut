/**
 * Environment hygiene for the dedicated tmux server and the claude processes it runs (ADR 0001 D27, D34).
 *
 * - `CLAUDECODE` / `CLAUDE_CODE_*`: inherited from a parent Claude Code session (e.g. a daemon started from
 *   a claude shell), they make the child record `derived-from via:"subprocess"`.
 * - `ORCA_*`: an active Orca would race ccx for permission decisions (first answer wins).
 * - `TMUX` / `TMUX_PANE`: a tmux client started from inside another tmux must not believe it is nested.
 */

/** true for variables a ccx-launched claude must never inherit (D27, D34). */
export function isScrubbedClaudeVar(name: string): boolean {
  return name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE_") || name.startsWith("ORCA_");
}

/** Names that `env -u` removes in the launch command: always CLAUDECODE, plus any matching var in `source`. */
export function scrubbedNames(source: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const names = new Set<string>(["CLAUDECODE"]);
  for (const name of Object.keys(source)) {
    if (isScrubbedClaudeVar(name) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
  }
  return [...names].sort();
}

/**
 * Environment for every tmux client process the daemon spawns. The first one starts the server, which then
 * hands this environment to every window (D27: the server env has CLAUDECODE, CLAUDE_CODE_*, ORCA_* removed).
 */
export function tmuxClientEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || isScrubbedClaudeVar(key) || key === "TMUX" || key === "TMUX_PANE") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}
