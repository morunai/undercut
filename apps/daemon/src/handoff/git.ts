/** What git says of a thread's folder for a handoff. Reads only, and takes no lock an agent could wait for. */
import { runGit } from "../git/worktrees";
import type { GitFacts } from "./build";

/** `since`: the commit the agent that takes over left. `head`: absent before the first commit. */
export async function gitFacts(
  folder: string,
  since?: string,
): Promise<{ facts: GitFacts; head?: string } | undefined> {
  const git = async (...args: string[]) => {
    const options = ["--no-optional-locks", "-c", "core.quotePath=false", "-c", "color.ui=false"];
    const r = await runGit("git", folder, [...options, ...args], { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
    return r.code === 0 ? r.stdout.trimEnd() : undefined;
  };
  const inside = await git("rev-parse", "--is-inside-work-tree").catch(() => undefined);
  if (inside !== "true") return undefined;
  const read = async (...args: string[]) => (await git(...args).catch(() => undefined)) ?? "";
  const [head, branch, status, diffStat, log] = await Promise.all([
    read("rev-parse", "--verify", "--quiet", "HEAD"),
    read("symbolic-ref", "--short", "--quiet", "HEAD"),
    read("status", "--short"),
    read("diff", "--no-ext-diff", "--stat", since ?? "HEAD"),
    read("log", "--no-show-signature", "--format=%h %s", ...(since ? ["-50", `${since}..HEAD`] : ["-5"])),
  ]);
  return { facts: { ...(branch ? { branch } : {}), status, diffStat, log }, ...(head ? { head } : {}) };
}
