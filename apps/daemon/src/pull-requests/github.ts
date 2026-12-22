/**
 * Pull requests of a checkout's branches, read with the user's own `gh` (never written): one GraphQL query for all
 * branches of a repository, with the repository it was forked from, where a fork's pull requests live.
 *
 * What counts as a branch's pull request:
 * - its head is the branch in the repository the branch is pushed to: another fork's branch of the same name is not it;
 * - never the default branch;
 * - a branch renamed after its push (`git branch -m`) is also looked up by the name it was pushed with.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PullRequest, PullRequestChecks, PullRequestState } from "@ccx/protocol";
import type { BranchGit } from "../git/branches";
import { gitDirs } from "../git/head";
import { runGit } from "../git/worktrees";
import { exec } from "../tmux/exec";

export const GH_TIMEOUT_MS = 15_000;
/** Branches asked for in one query. */
const BRANCHES_PER_QUERY = 40;

/** A pull request of a local branch. */
export interface FoundPullRequest {
  pr: PullRequest;
  /** When it was merged or closed. */
  closedAt?: number;
  /** Its last commit is what the local branch has: certainly this branch's work, not an older one of the same name. */
  atTip: boolean;
}

/** Runs `gh` with the arguments and returns what it printed. */
export type GhRunner = (args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export type GhProblem =
  /** gh is not installed or not signed in, or GitHub's rate limit is used up: no repository can be asked. */
  | "unavailable"
  /** This repository could not be read: offline, no access, gone. */
  | "failed";

export class GhError extends Error {
  constructor(
    readonly problem: GhProblem,
    message: string,
  ) {
    super(message);
  }
}

/** `gh` on `path`, never asking anything; looked up each time (it may be installed later). */
export function createGhRunner(env: Readonly<Record<string, string | undefined>>): GhRunner {
  return async (args) => {
    const bin = Bun.which("gh", { PATH: env.PATH ?? "" });
    if (!bin) throw new GhError("unavailable", "gh is not installed");
    return exec([bin, ...args], {
      cwd: "/",
      env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_DEBUG: undefined, NO_COLOR: "1" },
      timeoutMs: GH_TIMEOUT_MS,
    });
  };
}

export interface GitHubRemote {
  owner: string;
  name: string;
}

/**
 * `owner/name` of a github.com remote URL. An ssh host that is not github.com may be an alias of ~/.ssh/config:
 * `sshHost` says what it stands for.
 */
export async function parseGitHubRemote(
  url: string,
  sshHost: (host: string) => Promise<string>,
): Promise<GitHubRemote | undefined> {
  const m =
    /^(https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url) ??
    // scp form: git@host:owner/name.git (a host of one letter or with a slash before the colon is a path)
    /^(?:([^@/:]+)@)?([^/:]{2,}):\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return undefined;
  const [, , host = "", owner = "", name = ""] = m;
  const isGitHub = (h: string) => ["github.com", "www.github.com", "ssh.github.com"].includes(h.toLowerCase());
  const alias = !/^(https?|git):/i.test(url) && /^\w[\w.-]*$/.test(host);
  if (!isGitHub(host) && !(alias && isGitHub(await sshHost(host)))) return undefined;
  return { owner, name };
}

const sshHosts = new Map<string, Promise<string>>();

/** The host name ssh connects to for `host` (`ssh -G` only reads the configuration, as gh does). */
export function resolveSshHost(host: string): Promise<string> {
  const known = sshHosts.get(host);
  if (known) return known;
  const asked = exec(["ssh", "-G", host], { timeoutMs: 3000 }).then(
    (r) => /^hostname (.+)$/m.exec(r.stdout)?.[1] ?? host,
    () => host,
  );
  sshHosts.set(host, asked);
  return asked;
}

/** The remote's default branch as the last clone or fetch recorded it, without git. */
function recordedDefault(repo: string, remote: string): string | undefined {
  const common = gitDirs(repo)?.common;
  if (!common) return undefined;
  try {
    const head = readFileSync(join(common, "refs/remotes", remote, "HEAD"), "utf8").trim();
    const prefix = `ref: refs/remotes/${remote}/`;
    return head.startsWith(prefix) ? head.slice(prefix.length) : undefined;
  } catch {
    return undefined;
  }
}

/** Branches that are the default one as far as this checkout can tell: nobody asks GitHub about them. */
export function isDefaultBranch(repo: string, branch: string): boolean {
  return branch === "main" || branch === "master" || branch === recordedDefault(repo, "origin");
}

interface HeadRef {
  /** The local branch. */
  branch: string;
  /** Its names on GitHub, the likeliest first. */
  names: string[];
  tip?: string;
}

/** Where each branch is pushed to, by repository. Branches without a GitHub remote are left out. */
async function headsByRepository(
  repo: string,
  branches: readonly string[],
  git: Pick<BranchGit, "renamedFrom">,
  sshHost: (host: string) => Promise<string>,
): Promise<Array<{ remote: GitHubRemote; heads: HeadRef[] }>> {
  const read = async (args: string[]) => {
    const r = await runGit("git", repo, args, { timeoutMs: 5000 });
    return r.code === 0 ? r.stdout : "";
  };
  const config = new Map<string, string>();
  const pattern = "^(branch\\..*\\.(remote|pushremote|merge)|remote\\.pushdefault|remote\\..*\\.url)$";
  for (const entry of (await read(["config", "--null", "--get-regexp", pattern])).split("\0")) {
    const nl = entry.indexOf("\n");
    if (nl > 0) config.set(entry.slice(0, nl), entry.slice(nl + 1));
  }
  const remotes = [...config.keys()].flatMap((k) => /^remote\.(.+)\.url$/.exec(k)?.[1] ?? []);
  const fallback = remotes.includes("origin") ? "origin" : remotes[0];
  const tips = new Map(
    (await read(["for-each-ref", "--format=%(refname) %(objectname)", ...branches.map((b) => `refs/heads/${b}`)]))
      .split("\n")
      .map((line) => line.replace(/^refs\/heads\//, "").split(" ") as [string, string]),
  );

  const repositories = new Map<string, Promise<GitHubRemote | undefined>>();
  const repositoryOf = (remote: string) => {
    const known = repositories.get(remote);
    if (known) return known;
    const parsed = (async () => {
      if (!remotes.includes(remote)) return parseGitHubRemote(remote, sshHost); // the config names a URL
      // git's own answer: url.<base>.insteadOf applies.
      for (const args of [["--push"], []]) {
        const url = (await read(["remote", "get-url", ...args, remote])).split("\n")[0]?.trim();
        const found = url ? await parseGitHubRemote(url, sshHost) : undefined;
        if (found) return found;
      }
      return undefined;
    })();
    repositories.set(remote, parsed);
    return parsed;
  };

  const out = new Map<string, { remote: GitHubRemote; heads: HeadRef[] }>();
  for (const branch of branches) {
    const of = (key: string) => config.get(`branch.${branch}.${key}`);
    const tracked = of("remote");
    const remote =
      of("pushremote") ?? config.get("remote.pushdefault") ?? (tracked && tracked !== "." ? tracked : fallback);
    const repository = remote === undefined ? undefined : await repositoryOf(remote);
    if (!repository) continue;
    const names = [branch];
    // Tracking another name usually means "started from it" (origin/main); only a rename makes it this branch.
    const upstream = of("merge")?.replace(/^refs\/heads\//, "");
    if (upstream && upstream !== branch && !isDefaultBranch(repo, upstream)) {
      if (await git.renamedFrom(repo, upstream, branch).catch(() => false)) names.push(upstream);
    }
    const tip = tips.get(branch);
    const key = `${repository.owner}/${repository.name}`.toLowerCase();
    const entry = out.get(key) ?? { remote: repository, heads: [] };
    entry.heads.push({ branch, names, ...(tip ? { tip } : {}) });
    out.set(key, entry);
  }
  return [...out.values()];
}

interface PullRequestNode {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefOid: string;
  closedAt: string | null;
  headRepository: { nameWithOwner: string } | null;
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } }> };
}

type RepositoryNode = {
  nameWithOwner: string;
  defaultBranchRef: { name: string } | null;
} & Record<`b${number}`, { nodes: Array<PullRequestNode | null> } | null>;

const CHECKS: Record<string, PullRequestChecks> = {
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
  PENDING: "running",
  EXPECTED: "running",
};

function query(count: number): string {
  const each = (f: (i: number) => string) => Array.from({ length: count }, (_, i) => f(i)).join(" ");
  return `query($owner:String!,$name:String!,${each((i) => `$b${i}:String!`)}){
repository(owner:$owner,name:$name){...R parent{...R}}}
fragment R on Repository{nameWithOwner defaultBranchRef{name} ${each(
    (i) => `b${i}:pullRequests(headRefName:$b${i},first:20,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{...P}}`,
  )}}
fragment P on PullRequest{number title url state isDraft headRefOid closedAt headRepository{nameWithOwner}
commits(last:1){nodes{commit{statusCheckRollup{state}}}}}`;
}

async function ask(gh: GhRunner, remote: GitHubRemote, names: readonly string[]): Promise<RepositoryNode[]> {
  const vars = [`owner=${remote.owner}`, `name=${remote.name}`, ...names.map((n, i) => `b${i}=${n}`)];
  const args = ["api", "graphql", "--hostname", "github.com", "-f", `query=${query(names.length)}`];
  const r = await gh([...args, ...vars.flatMap((v) => ["-f", v])]);
  let answer: { data?: { repository?: (RepositoryNode & { parent?: RepositoryNode | null }) | null } } = {};
  try {
    answer = JSON.parse(r.stdout);
  } catch {
    // no answer: explained by the exit code and stderr
  }
  const repository = answer.data?.repository;
  // gh exits 1 on any error in the answer; one part it may not show (checks of a private app) leaves the rest usable.
  if (repository) return [repository, ...(repository.parent ? [repository.parent] : [])];
  const said = `${r.stderr} ${r.stdout}`;
  const unavailable = r.code === 4 || /rate limit|HTTP 401|gh auth login|abuse detection/i.test(said);
  throw new GhError(
    unavailable ? "unavailable" : "failed",
    `gh: ${r.stderr.trim().split("\n")[0] || `exit ${r.code}`}`,
  );
}

const ORDER: Record<PullRequestState, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** The most relevant first: open, draft, merged, closed, then the newest. */
export function byRelevance(a: PullRequest, b: PullRequest): number {
  return ORDER[a.state] - ORDER[b.state] || b.number - a.number;
}

/**
 * Pull requests of `branches` of the checkout at `repo`, by branch, the most relevant first. One gh call per GitHub
 * repository (and per 40 branches); none when no branch has a GitHub remote. Throws GhError.
 */
export async function readPullRequests(
  repo: string,
  branches: readonly string[],
  deps: { gh: GhRunner; git: Pick<BranchGit, "renamedFrom">; sshHost?: (host: string) => Promise<string> },
): Promise<Map<string, FoundPullRequest[]>> {
  const found = new Map<string, FoundPullRequest[]>();
  const groups = await headsByRepository(repo, branches, deps.git, deps.sshHost ?? resolveSshHost);
  for (const { remote, heads } of groups) {
    const names = [...new Set(heads.flatMap((h) => h.names))];
    for (let at = 0; at < names.length; at += BRANCHES_PER_QUERY) {
      const asked = names.slice(at, at + BRANCHES_PER_QUERY);
      const repositories = await ask(deps.gh, remote, asked);
      const head = repositories[0]?.nameWithOwner.toLowerCase();
      const defaults = new Set(repositories.map((r) => r.defaultBranchRef?.name));
      for (const { branch, names: own, tip } of heads) {
        const list = found.get(branch) ?? [];
        for (const name of own) {
          const i = asked.indexOf(name);
          if (i < 0 || defaults.has(name)) continue;
          for (const r of repositories) {
            for (const node of r[`b${i}`]?.nodes ?? []) {
              if (!node || node.headRepository?.nameWithOwner.toLowerCase() !== head) continue;
              if (!node.url.startsWith("https://github.com/")) continue;
              const rollup = node.commits.nodes[0]?.commit.statusCheckRollup?.state;
              const checks = rollup ? CHECKS[rollup] : undefined;
              const open: PullRequestState = node.isDraft ? "draft" : "open";
              list.push({
                pr: {
                  number: node.number,
                  title: node.title,
                  url: node.url,
                  state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : open,
                  ...(checks ? { checks } : {}),
                  repository: r.nameWithOwner,
                  branch,
                },
                ...(node.closedAt ? { closedAt: Date.parse(node.closedAt) } : {}),
                atTip: tip !== undefined && tip === node.headRefOid,
              });
            }
          }
        }
        if (list.length > 0)
          found.set(
            branch,
            list.sort((a, b) => byRelevance(a.pr, b.pr)),
          );
      }
    }
  }
  return found;
}
