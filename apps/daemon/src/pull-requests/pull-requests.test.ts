/** Pull requests of the threads' branches: real git checkouts, the real store and bus, a scripted `gh`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lane, PullRequest, Thread } from "@ccx/protocol";
import { InMemoryEventBus } from "../events";
import { createBranchGit } from "../git/branches";
import { createStore, type SqliteStore } from "../store";
import { tempDir } from "../testing";
import { createGhRunner, GhError, type GhRunner, parseGitHubRemote, readPullRequests } from "./github";
import { ACTIVE_MS, CHECKS_PACE_MS, PACE_MS, PullRequestTracker, VIEWED_MS } from "./tracker";

const START = 1_800_000_000_000;

interface Pr {
  number: number;
  branch: string;
  head?: string | null;
  state?: "OPEN" | "CLOSED" | "MERGED";
  draft?: boolean;
  checks?: string;
  closedAt?: number;
  oid?: string;
  /** Opened in the repository the fork came from. */
  upstream?: boolean;
}

/** A GitHub with these pull requests of acme/shop (default branch main). */
class FakeGitHub {
  prs: Pr[] = [];
  parent: string | undefined;
  fails: { code: number; stderr: string } | undefined;
  calls: Array<{ owner: string; name: string; branches: string[] }> = [];

  readonly gh: GhRunner = async (args) => {
    const vars = new Map(args.filter((_, i) => args[i - 1] === "-f").map((v) => v.split(/=(.*)/s) as [string, string]));
    const branches = [...vars].filter(([k]) => /^b\d+$/.test(k)).map(([, v]) => v);
    this.calls.push({ owner: vars.get("owner") ?? "", name: vars.get("name") ?? "", branches });
    if (this.fails) return { ...this.fails, stdout: "" };
    const own = `${vars.get("owner")}/${vars.get("name")}`;
    const repository = (nameWithOwner: string, prs: Pr[]) => ({
      nameWithOwner,
      defaultBranchRef: { name: "main" },
      ...Object.fromEntries(
        branches.map((b, i) => [
          `b${i}`,
          {
            nodes: prs
              .filter((p) => p.branch === b)
              .map((p) => ({
                number: p.number,
                title: `PR ${p.number}`,
                url: `https://github.com/${nameWithOwner}/pull/${p.number}`,
                state: p.state ?? "OPEN",
                isDraft: p.draft === true,
                headRefOid: p.oid ?? "0".repeat(40),
                closedAt: p.closedAt ? new Date(p.closedAt).toISOString() : null,
                headRepository: p.head === null ? null : { nameWithOwner: p.head ?? own },
                commits: { nodes: [{ commit: { statusCheckRollup: p.checks ? { state: p.checks } : null } }] },
              })),
          },
        ]),
      ),
    });
    const answer = {
      ...repository(
        own,
        this.prs.filter((p) => !p.upstream),
      ),
      parent: this.parent
        ? repository(
            this.parent,
            this.prs.filter((p) => p.upstream),
          )
        : null,
    };
    return { code: 0, stdout: JSON.stringify({ data: { repository: answer } }), stderr: "" };
  };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function checkout(url = "https://github.com/acme/shop.git", ...branches: string[]): string {
  const repo = join(tempDir("pr-"), "shop");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  if (url) git(repo, "remote", "add", "origin", url);
  for (const b of branches) git(repo, "branch", b);
  return repo;
}

const sshHost = async (host: string) => (host === "github-work" ? "github.com" : host);
const read = async (hub: FakeGitHub, repo: string, ...branches: string[]) =>
  readPullRequests(repo, branches, { gh: hub.gh, git: createBranchGit(), sshHost });
const numbers = async (hub: FakeGitHub, repo: string, branch: string) =>
  ((await read(hub, repo, branch)).get(branch) ?? []).map((f) => f.pr.number);

describe("remotes", () => {
  test.each([
    ["https://github.com/acme/shop.git", true],
    ["https://user@github.com/acme/shop/", true],
    ["git@github.com:acme/shop.git", true],
    ["ssh://git@github.com/acme/shop", true],
    ["ssh://git@ssh.github.com:443/acme/shop.git", true],
    ["git@github-work:acme/shop.git", true],
    ["https://github-work/acme/shop.git", false],
    ["https://gitlab.com/acme/shop.git", false],
    ["https://github.com.example.org/acme/shop.git", false],
    ["git@-oProxyCommand:acme/shop.git", false],
    ["../shop.git", false],
    ["/srv/git/acme/shop.git", false],
  ])("%s", async (url, ok) => {
    expect(await parseGitHubRemote(url, sshHost)).toEqual(ok ? { owner: "acme", name: "shop" } : undefined);
  });
});

describe("which pull request is a branch's", () => {
  test("number, state and checks, in one call for all branches", async () => {
    const hub = new FakeGitHub();
    hub.prs = [
      { number: 1, branch: "a", checks: "PENDING" },
      { number: 2, branch: "b", draft: true, checks: "ERROR" },
      { number: 3, branch: "c", state: "MERGED", checks: "SUCCESS", closedAt: START },
      { number: 4, branch: "d", state: "CLOSED", closedAt: START },
    ];
    const found = await read(hub, checkout(undefined, "a", "b", "c", "d", "none"), "a", "b", "c", "d", "none");
    const pr = (branch: string) => found.get(branch)?.[0]?.pr;
    expect(pr("a")).toEqual({
      number: 1,
      title: "PR 1",
      url: "https://github.com/acme/shop/pull/1",
      state: "open",
      checks: "running",
      repository: "acme/shop",
      branch: "a",
    });
    expect([pr("b")?.state, pr("b")?.checks]).toEqual(["draft", "failed"]);
    expect([pr("c")?.state, pr("c")?.checks]).toEqual(["merged", "passed"]);
    expect(pr("d")).toMatchObject({ state: "closed" });
    expect(pr("d")).not.toHaveProperty("checks");
    expect(found.has("none")).toBe(false);
    expect(hub.calls).toHaveLength(1);
  });

  test("not another fork's branch of the same name, nor one whose fork is gone", async () => {
    const hub = new FakeGitHub();
    hub.prs = [
      { number: 7, branch: "fix", head: "someone/shop" },
      { number: 8, branch: "fix", head: null },
    ];
    const repo = checkout(undefined, "fix");
    expect(await numbers(hub, repo, "fix")).toEqual([]);
    hub.prs.push({ number: 9, branch: "fix" });
    expect(await numbers(hub, repo, "fix")).toEqual([9]);
  });

  test("a fork's pull request in the repository it came from", async () => {
    const hub = new FakeGitHub();
    hub.parent = "upstream/shop";
    hub.prs = [
      { number: 20, branch: "fix", upstream: true, head: "acme/shop" },
      { number: 21, branch: "fix", upstream: true, head: "someone/shop" },
    ];
    const found = await read(hub, checkout(undefined, "fix"), "fix");
    expect(found.get("fix")?.map((f) => f.pr.repository)).toEqual(["upstream/shop"]);
  });

  test("the remote a branch is pushed to decides", async () => {
    const hub = new FakeGitHub();
    const repo = checkout("https://github.com/upstream/shop.git", "a", "b", "c");
    git(repo, "remote", "add", "mine", "git@github.com:acme/shop.git");
    git(repo, "config", "branch.a.remote", "origin");
    git(repo, "config", "branch.a.pushRemote", "mine");
    git(repo, "config", "branch.b.remote", "https://github.com/friend/shop.git");
    await read(hub, repo, "a", "b", "c");
    expect(hub.calls.map((c) => [c.owner, c.branches])).toEqual([
      ["acme", ["a"]],
      ["friend", ["b"]],
      ["upstream", ["c"]],
    ]);
  });

  test("the default branch is never matched, whatever it is called", async () => {
    const hub = new FakeGitHub();
    hub.prs = [{ number: 5, branch: "main" }];
    expect(await numbers(hub, checkout(), "main")).toEqual([]);
  });

  test("a branch renamed after its push keeps its pull request; one started from another branch does not take it", async () => {
    const hub = new FakeGitHub();
    hub.prs = [{ number: 6, branch: "old" }];
    const repo = checkout(undefined, "old");
    git(repo, "config", "branch.old.remote", "origin");
    git(repo, "config", "branch.old.merge", "refs/heads/old");
    git(repo, "branch", "child", "old");
    git(repo, "config", "branch.child.remote", "origin");
    git(repo, "config", "branch.child.merge", "refs/heads/old");
    expect(await numbers(hub, repo, "child")).toEqual([]);
    git(repo, "branch", "-m", "old", "new");
    expect(await numbers(hub, repo, "new")).toEqual([6]);
  });

  test("no GitHub remote: gh is not run", async () => {
    const hub = new FakeGitHub();
    expect(await numbers(hub, checkout("https://gitlab.com/acme/shop.git", "a"), "a")).toEqual([]);
    expect(await numbers(hub, checkout("", "a"), "a")).toEqual([]);
    expect(hub.calls).toEqual([]);
  });
});

describe("gh", () => {
  const fakeGh = (script: string) => {
    const dir = tempDir("gh-");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, "gh"), 0o755);
    return createGhRunner({ PATH: `${dir}:/usr/bin:/bin` });
  };
  const problem = async (gh: GhRunner) => {
    const read = readPullRequests(checkout(undefined, "a"), ["a"], { gh, git: createBranchGit(), sshHost });
    return read.then(
      () => "none",
      (e) => (e instanceof GhError ? e.problem : e),
    );
  };

  test("missing, signed out, limited or without access", async () => {
    expect(await problem(createGhRunner({ PATH: tempDir("empty-") }))).toBe("unavailable");
    expect(await problem(fakeGh("echo 'please run: gh auth login' >&2; exit 4"))).toBe("unavailable");
    expect(await problem(fakeGh("echo 'gh: API rate limit exceeded' >&2; exit 1"))).toBe("unavailable");
    expect(await problem(fakeGh(`echo '{"data":{"repository":null}}'; echo 'gh: not found' >&2; exit 1`))).toBe(
      "failed",
    );
    expect(await problem(fakeGh("echo 'error connecting to api.github.com' >&2; exit 1"))).toBe("failed");
  });

  test("it is only asked to read, and never to prompt", async () => {
    const out = join(tempDir("gh-out-"), "args");
    await problem(fakeGh(`echo "$GH_PROMPT_DISABLED $*" > '${out}'; exit 1`));
    const said = await Bun.file(out).text();
    expect(said).toStartWith("1 api graphql --hostname github.com -f query=query(");
    expect(said).not.toContain("mutation");
  });
});

describe("PullRequestTracker", () => {
  let now = START;
  let hub: FakeGitHub;
  let store: SqliteStore;
  let bus: InMemoryEventBus;
  let lanes: Lane[];
  let tracker: PullRequestTracker;
  let sent: Array<{ threadId: string; pullRequests: PullRequest[] }>;
  let tick: () => Promise<void>;

  const project = (id: string, repoPath: string, kind?: "workspace") =>
    store.insertProject({ id, name: id, repoPath, createdAt: now, ...(kind ? { kind } : {}) } as never);
  const thread = (id: string, over: Partial<Thread> = {}): Thread => {
    const t = {
      id,
      projectId: "p",
      title: id,
      kind: "task",
      cwd: "/Users/me/shop",
      tmuxWindow: id,
      status: "idle",
      sessionIds: [],
      pinned: false,
      createdAt: now,
      updatedAt: now,
      ...over,
    } as Thread;
    store.insertThread(t);
    return t;
  };
  /** The tracker's short timers have run and what they asked for is done. */
  const settle = async () => {
    await Bun.sleep(100);
    await tracker.whenIdle();
  };
  const shown = (id: string) =>
    tracker
      .list()
      .find((t) => t.threadId === id)
      ?.pullRequests.map((pr) => pr.number);

  beforeEach(() => {
    now = START;
    hub = new FakeGitHub();
    store = createStore({ path: ":memory:", clock: { now: () => now } });
    bus = new InMemoryEventBus();
    sent = [];
    bus.subscribe((e) => {
      if (e.type === "thread.pullRequests") sent.push(e.payload);
    });
    lanes = [];
    tracker = new PullRequestTracker({
      store,
      lanes: { list: (f = {}) => lanes.filter((l) => l.threadId === f.threadId) },
      bus,
      clock: { now: () => now },
      gh: (args) => hub.gh(args),
      git: createBranchGit(),
      intervalMs: 1_000_000,
      pushDelaysMs: [10, 60],
      settleMs: 10,
    });
    tick = async () => {
      tracker.tick();
      await settle();
    };
  });
  afterEach(() => tracker.stop());

  test("one call for a repository's threads; each gets its own; the event and the snapshot list say the same", async () => {
    project("p", checkout(undefined, "a", "b"));
    thread("t1", { branch: "a" });
    thread("t2", { branch: "b" });
    thread("t3", { branch: "a" });
    thread("t4", { branch: "main" });
    hub.prs = [
      { number: 1, branch: "a" },
      { number: 2, branch: "b" },
    ];
    tracker.start();
    await settle();
    expect(hub.calls.map((c) => c.branches)).toEqual([["a", "b"]]);
    expect([shown("t1"), shown("t2"), shown("t3"), shown("t4")]).toEqual([[1], [2], [1], undefined]);
    expect(sent.map((s) => s.threadId).sort()).toEqual(["t1", "t2", "t3"]);
  });

  test("a repository with only default branches is never asked about", async () => {
    project("p", checkout());
    thread("t1", { branch: "main" });
    tracker.start();
    await tick();
    tracker.observeHook({ threadId: "t1", command: "git push" });
    await settle();
    expect(hub.calls).toEqual([]);
  });

  test("the slow pace: while worked in, faster while checks run, not when idle or merged", async () => {
    project("p", checkout(undefined, "a"));
    thread("t1", { branch: "a" });
    hub.prs = [{ number: 1, branch: "a", checks: "SUCCESS" }];
    tracker.start();
    await settle();
    now += PACE_MS - 1;
    await tick();
    expect(hub.calls).toHaveLength(1);
    hub.prs = [{ number: 1, branch: "a", checks: "PENDING" }];
    now += 1;
    await tick();
    expect(hub.calls).toHaveLength(2);
    now += CHECKS_PACE_MS;
    await tick();
    expect(hub.calls).toHaveLength(3);
    now = START + ACTIVE_MS;
    await tick();
    expect(hub.calls).toHaveLength(3);
    // An app connects: an open pull request may have been merged meanwhile.
    now += VIEWED_MS;
    hub.prs = [{ number: 1, branch: "a", state: "MERGED", closedAt: now }];
    tracker.viewed();
    await settle();
    expect(sent.at(-1)?.pullRequests[0]?.state).toBe("merged");
    now += VIEWED_MS;
    tracker.viewed();
    store.updateThread("t1", { status: "working" });
    await tick();
    expect(hub.calls).toHaveLength(4);
  });

  test("a push and `gh pr create` ask again, now and when checks have started; other commands do not", async () => {
    project("p", checkout(undefined, "a"));
    thread("t1", { branch: "a" });
    tracker.start();
    await settle();
    tracker.observeHook({ threadId: "t1", command: "git status && npm test" });
    await settle();
    expect(hub.calls).toHaveLength(1);
    hub.prs = [{ number: 1, branch: "a" }];
    tracker.observeHook({ threadId: "t1", command: "git push -u origin a && gh pr create --fill" });
    await settle();
    expect(hub.calls).toHaveLength(3);
    expect(shown("t1")).toEqual([1]);
  });

  test("a turn's end asks again, at most once a minute", async () => {
    project("p", checkout(undefined, "a"));
    thread("t1", { branch: "a" });
    tracker.start();
    await settle();
    const end = () => bus.publish("thread.status", { threadId: "t1", status: "idle", previousStatus: "working" }, "t1");
    end();
    await settle();
    expect(hub.calls).toHaveLength(1);
    now += 60_000;
    end();
    await settle();
    expect(hub.calls).toHaveLength(2);
  });

  test("a switched branch: the old pull request goes at once, the new one is looked up", async () => {
    project("p", checkout(undefined, "a", "b"));
    thread("t1", { branch: "a" });
    hub.prs = [
      { number: 1, branch: "a" },
      { number: 2, branch: "b" },
    ];
    tracker.start();
    await settle();
    bus.publish("thread.updated", { thread: store.updateThread("t1", { branch: "b" }) }, "t1");
    expect(sent.at(-1)).toEqual({ threadId: "t1", pullRequests: [] });
    await settle();
    expect(shown("t1")).toEqual([2]);
    store.deleteThread("t1");
    bus.publish("thread.deleted", { threadId: "t1" }, "t1");
    expect(tracker.list()).toEqual([]);
  });

  test("a reused branch name does not bring back an older thread's merged pull request", async () => {
    const repo = checkout(undefined, "fix", "same");
    project("p", repo);
    thread("t1", { branch: "fix" });
    thread("t2", { branch: "same" });
    const oid = git(repo, "rev-parse", "same");
    hub.prs = [
      { number: 1, branch: "fix", state: "MERGED", closedAt: START - 1000 },
      { number: 2, branch: "same", state: "MERGED", closedAt: START - 1000, oid },
    ];
    tracker.start();
    await settle();
    expect([shown("t1"), shown("t2")]).toEqual([undefined, [2]]);
  });

  test("workspace threads: the pull requests of their lanes, open ones first", async () => {
    const root = tempDir("ws-");
    project("p", root, "workspace");
    const [api, web] = [checkout(undefined, "a"), checkout("https://github.com/acme/web.git", "b")];
    const lane = (id: string, repo: string, branch: string): Lane => ({
      id,
      projectId: "p",
      threadId: "t1",
      repo,
      branch,
      worktreePath: `/wt/${id}`,
      head: "x",
    });
    lanes = [lane("l1", api, "a"), lane("l2", web, "b"), lane("l3", web, "HEAD")];
    thread("t1");
    hub.prs = [
      { number: 4, branch: "a", state: "MERGED", closedAt: START },
      { number: 3, branch: "b" },
    ];
    tracker.start();
    await settle();
    expect(shown("t1")).toEqual([3, 4]);
    expect(hub.calls).toHaveLength(2);
    lanes = lanes.slice(1);
    bus.publish("lane.removed", { laneId: "l1", projectId: "p" }, "t1");
    expect(shown("t1")).toEqual([3]);
  });

  test("signed out or offline: silent, what is known stays, and tries get rarer", async () => {
    project("p", checkout(undefined, "a"));
    thread("t1", { branch: "a", status: "working" });
    hub.prs = [{ number: 1, branch: "a" }];
    tracker.start();
    await settle();
    hub.fails = { code: 4, stderr: "gh auth login" };
    now += PACE_MS;
    await tick();
    expect(hub.calls).toHaveLength(2);
    await tick(); // paused for PACE_MS
    now += PACE_MS;
    await tick();
    expect(hub.calls).toHaveLength(3);
    now += PACE_MS; // now for twice as long
    await tick();
    expect(hub.calls).toHaveLength(3);
    now += PACE_MS;
    hub.fails = { code: 1, stderr: "error connecting to api.github.com" };
    await tick();
    expect(hub.calls).toHaveLength(4);
    hub.fails = undefined;
    tracker.observeHook({ threadId: "t1", command: "git push" });
    await settle();
    expect(hub.calls).toHaveLength(4);
    expect(shown("t1")).toEqual([1]);
    now += PACE_MS;
    await tick();
    expect(hub.calls).toHaveLength(5);
    expect(sent).toHaveLength(1);
  });
});
