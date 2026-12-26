import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { daemonUrl } from "./client";
import { EXIT } from "./errors";
import { type FakeDaemon, makeProject, makeThread, startFakeDaemon, statusEvent } from "./fake-daemon";
import { type CliDeps, runCli } from "./run";

let daemon: FakeDaemon;
let out: string[];
let err: string[];
const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

function cli(argv: string[], deps: Partial<CliDeps> = {}) {
  return runCli(argv, io, { env: daemon.env, cwd: "/", ...deps });
}

beforeEach(() => {
  daemon = startFakeDaemon(join(tempDir("cli-"), "ccx-home"));
  out = [];
  err = [];
});
afterEach(() => daemon.stop());

async function until(cond: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

describe("project", () => {
  test("add resolves the path against cwd and sends the name", async () => {
    expect(await cli(["project", "add", "repo", "--name", "Repo"], { cwd: "/srv" })).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/projects",
      body: { repoPath: "/srv/repo", name: "Repo" },
    });
    expect(out[0]).toStartWith("added Repo  prj_");
  });

  test("list (human + json)", async () => {
    const p = makeProject({ name: "api" });
    daemon.state.projects.push(p);
    daemon.state.threads.push(makeThread(p.id));
    expect(await cli(["project", "list"])).toBe(0);
    expect(out).toEqual([`api  ${p.id}  /srv/web  (1 thread)`]);
    out = [];
    expect(await cli(["project", "ls", "--json"])).toBe(0);
    expect(JSON.parse(out[0] as string)).toEqual([p]);
  });

  test("bare `ccx project` prints usage with EX_USAGE", async () => {
    expect(await cli(["project"])).toBe(EXIT.usage);
    expect(out.join("\n")).toContain("usage: ccx project");
  });
});

describe("thread new", () => {
  test("by project name, with prompt and options", async () => {
    const p = makeProject({ name: "web" });
    daemon.state.projects.push(p);
    const code = await cli(["thread", "new", "web", "Fix login", "--prompt", "go", "--kind", "issue", "--no-worktree"]);
    expect(code).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({
      projectId: p.id,
      title: "Fix login",
      prompt: "go",
      kind: "issue",
      worktree: false,
    });
    expect(out[0]).toContain("created in web: ○ thr_");
  });

  test("an unknown existing directory is sent as repoPath (registers the project)", async () => {
    const repo = tempDir("repo-");
    expect(await cli(["thread", "new", repo, "T", "--branch", "b", "--base", "main"])).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ repoPath: repo, title: "T", branch: "b", baseRef: "main" });
  });

  test("project matched by repo path relative to cwd", async () => {
    const repo = tempDir("repo-");
    const p = makeProject({ repoPath: repo });
    daemon.state.projects.push(p);
    expect(await cli(["thread", "new", ".", "T"], { cwd: repo })).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ projectId: p.id, title: "T" });
  });

  test("unknown project and bad kind fail before POSTing", async () => {
    expect(await cli(["thread", "new", "nope", "T"])).toBe(EXIT.error);
    expect(err[0]).toContain('unknown project "nope"');
    expect(await cli(["thread", "new", "x", "T", "--kind", "fork"])).toBe(EXIT.usage);
    expect(await cli(["thread", "new", "x"])).toBe(EXIT.usage);
    expect(daemon.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("terminal threads and projects", () => {
  test("thread new --terminal", async () => {
    const p = makeProject({ name: "web" });
    daemon.state.projects.push(p);
    expect(await cli(["thread", "new", "web", "Shell", "--terminal"])).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ projectId: p.id, title: "Shell", kind: "terminal" });
  });

  test("project rename and rm", async () => {
    const p = makeProject({ name: "web" });
    daemon.state.projects.push(p);
    daemon.state.threads.push(makeThread(p.id, { title: "t" }));
    expect(await cli(["project", "rename", "web", "Storefront"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "PATCH",
      path: `/v1/projects/${p.id}`,
      body: { name: "Storefront" },
    });
    // Threads and no --force (non-interactive): refused before any DELETE.
    expect(await cli(["project", "rm", "Storefront"])).toBe(EXIT.error);
    expect(daemon.requests.some((r) => r.method === "DELETE")).toBe(false);
    expect(await cli(["project", "rm", "Storefront", "--force"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ method: "DELETE", query: "?force=true" });
    expect(out.at(-1)).toContain("removed project Storefront (1 thread(s) deleted)");
    expect(daemon.state.projects).toHaveLength(0);
  });
});

describe("groups", () => {
  test("group add / ls / rename / color / rm, by name within a project", async () => {
    const p = makeProject({ name: "web" });
    daemon.state.projects.push(p);
    expect(await cli(["group", "add", "web", "Auth", "--color", "teal"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/projects/${p.id}/groups`,
      body: { name: "Auth", color: "teal" },
    });
    const g = daemon.state.groups?.[0];
    expect(out.at(-1)).toBe(`added group Auth (${g?.id}) to web`);
    expect(await cli(["group", "add", "web", "X", "--color", "red"])).toBe(EXIT.usage);
    expect(await cli(["group", "ls"])).toBe(0);
    expect(out.slice(-2)).toEqual([`web (${p.id})`, `  ${g?.id}  Auth  [teal]  0 thread(s)`]);
    expect(await cli(["group", "rename", "auth", "Login"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "PATCH",
      path: `/v1/groups/${g?.id}`,
      body: { name: "Login" },
    });
    expect(await cli(["group", "color", "Login", "pink", "--project", "web"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ body: { color: "pink" } });
    expect(await cli(["group", "rm", "nope"])).toBe(EXIT.error);
    expect(err.at(-1)).toContain('unknown group "nope"');
    expect(await cli(["group", "rm", "Login"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/groups/${g?.id}` });
    expect(out.at(-1)).toBe("removed group Login (0 thread(s) are ungrouped now)");
  });

  test("a name used in two projects needs --project", async () => {
    const a = makeProject({ name: "a", repoPath: "/srv/a" });
    const b = makeProject({ name: "b", repoPath: "/srv/b" });
    daemon.state.projects.push(a, b);
    expect(await cli(["group", "add", "a", "Auth"])).toBe(0);
    expect(await cli(["group", "add", "b", "Auth"])).toBe(0);
    expect(await cli(["group", "rename", "Auth", "X"])).toBe(EXIT.error);
    expect(err.at(-1)).toContain("ambiguous");
    expect(await cli(["group", "rename", "Auth", "X", "--project", "b"])).toBe(0);
    expect(daemon.state.groups?.map((g) => g.name)).toEqual(["Auth", "X"]);
  });

  test("thread group <thread> <group> | --none; thread new --group", async () => {
    const p = makeProject({ name: "web" });
    const other = makeProject({ name: "api", repoPath: "/srv/api" });
    daemon.state.projects.push(p, other);
    const t = makeThread(p.id, { title: "Fix" });
    daemon.state.threads.push(t);
    expect(await cli(["group", "add", "web", "Auth"])).toBe(0);
    expect(await cli(["group", "add", "api", "Billing"])).toBe(0);
    const [auth] = daemon.state.groups ?? [];
    expect(await cli(["thread", "group", "Fix", "auth"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ method: "PATCH", body: { groupId: auth?.id } });
    expect(out.at(-1)).toBe(`${t.id} is now in group Auth`);
    // Only groups of the thread's own project are found.
    expect(await cli(["thread", "group", "Fix", "Billing"])).toBe(EXIT.error);
    expect(await cli(["thread", "group", "Fix", "--none"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ method: "PATCH", body: { groupId: null } });
    expect(await cli(["thread", "group", "Fix"])).toBe(EXIT.usage);
    expect(await cli(["thread", "new", "web", "Next", "--group", "Auth"])).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ projectId: p.id, title: "Next", groupId: auth?.id });
  });
});

describe("thread list", () => {
  test("tree with ↳ for forks and status glyphs, optionally one project", async () => {
    const p = makeProject({ name: "web" });
    const q = makeProject({ name: "api" });
    const root = makeThread(p.id, { title: "root", status: "working" });
    const fork = makeThread(p.id, { title: "alt", kind: "fork", parentThreadId: root.id, status: "needs_input" });
    const other = makeThread(q.id, { title: "other", status: "done" });
    daemon.state.projects.push(p, q);
    daemon.state.threads.push(root, fork, other);

    expect(await cli(["thread", "list"])).toBe(0);
    expect(out).toEqual([
      `web  ${p.id}  /srv/web  (2 threads)`,
      `  ● ${root.id}  working     root`,
      `  ↳ ◆ ${fork.id}  needs_input alt`,
      `api  ${q.id}  /srv/web  (1 thread)`,
      `  ✓ ${other.id}  done        other`,
    ]);
    out = [];
    expect(await cli(["thread", "list", "api", "--json"])).toBe(0);
    expect(JSON.parse(out[0] as string)).toEqual([other]);
  });
});

describe("thread fork / rm / prompt", () => {
  let p: ReturnType<typeof makeProject>;
  let t: ReturnType<typeof makeThread>;
  beforeEach(() => {
    p = makeProject();
    t = makeThread(p.id, { title: "Parent" });
    daemon.state.projects.push(p);
    daemon.state.threads.push(t);
  });

  test("fork by full id skips the state lookup and sends --name as title", async () => {
    expect(await cli(["thread", "fork", t.id, "--name", "try B", "--prompt", "hi"])).toBe(0);
    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]).toMatchObject({
      path: `/v1/threads/${t.id}/fork`,
      body: { title: "try B", prompt: "hi" },
    });
    expect(out[0]).toContain(`(fork of ${t.id})`);
  });

  test("fork by title or id prefix; ambiguous and unknown refs are rejected", async () => {
    expect(await cli(["thread", "fork", "Parent", "--worktree", "--branch", "x"])).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ worktree: true, branch: "x" });
    expect(await cli(["thread", "fork", t.id.slice(0, 10)])).toBe(EXIT.error); // the fork shares the prefix now
    expect(err.at(-1)).toContain("ambiguous");
    expect(await cli(["thread", "fork", "thr_"])).toBe(EXIT.error);
    expect(err.at(-1)).toContain('unknown thread "thr_"');
    expect(await cli(["thread", "fork", t.id, "--branch", "x"])).toBe(EXIT.usage);
  });

  test("rm: merged branch deletes straight away", async () => {
    expect(await cli(["thread", "rm", t.id])).toBe(0);
    expect(daemon.requests[0]).toMatchObject({ method: "DELETE", path: `/v1/threads/${t.id}`, query: "" });
    expect(out[0]).toContain(`deleted ${t.id}`);
  });

  test("rm: unmerged branch needs --force or a confirmation", async () => {
    daemon.unmerged.add(t.id);
    expect(await cli(["thread", "rm", t.id])).toBe(EXIT.error);
    expect(err.at(-1)).toContain("is not merged; nothing was deleted (rerun with --force");
    expect(daemon.state.threads).toHaveLength(1);

    expect(await cli(["thread", "rm", t.id], { confirm: async () => false })).toBe(EXIT.error);
    expect(daemon.state.threads).toHaveLength(1);

    const asked: string[] = [];
    const confirm = async (q: string) => {
      asked.push(q);
      return true;
    };
    expect(await cli(["thread", "rm", t.id], { confirm })).toBe(0);
    expect(asked[0]).toContain("anyway (unmerged/uncommitted work is lost)?");
    expect(daemon.requests.at(-1)?.query).toBe("?force=true");
  });

  test("rm --force sends force=true without asking", async () => {
    daemon.unmerged.add(t.id);
    expect(await cli(["thread", "rm", t.id, "--force", "--json"])).toBe(0);
    expect(daemon.requests[0]?.query).toBe("?force=true");
    expect(JSON.parse(out[0] as string)).toMatchObject({ threadId: t.id, branchDeleted: true });
  });

  test("prompt", async () => {
    expect(await cli(["thread", "prompt", t.id, "run the tests", "--no-submit"])).toBe(0);
    expect(daemon.requests[0]).toMatchObject({ body: { text: "run the tests", submit: false } });
    expect(await cli(["thread", "prompt", t.id, "/compact", "--command"])).toBe(0);
    expect(daemon.requests[1]).toMatchObject({ body: { text: "/compact", asCommand: true } });
    expect(out.at(-1)).toBe(`sent to ${t.id}`);
  });

  test("trust, pin, done, note", async () => {
    expect(await cli(["thread", "trust", t.id])).toBe(0);
    expect(daemon.requests[0]).toMatchObject({ method: "POST", path: `/v1/threads/${t.id}/trust` });
    expect(await cli(["thread", "pin", t.id])).toBe(0);
    expect(daemon.requests[1]).toMatchObject({ method: "PATCH", body: { pinned: true } });
    expect(await cli(["thread", "done", t.id, "--off"])).toBe(0);
    expect(daemon.requests[2]).toMatchObject({ method: "PATCH", body: { done: false } });
    expect(await cli(["thread", "note", t.id, "waiting on CI"])).toBe(0);
    expect(daemon.requests[3]).toMatchObject({ method: "PATCH", body: { statusNote: "waiting on CI" } });
    expect(out.at(-1)).toBe(`${t.id}: waiting on CI`);
    expect(await cli(["thread", "note", t.id, "--clear"])).toBe(0);
    expect(daemon.requests[4]).toMatchObject({ method: "PATCH", body: { statusNote: null } });
  });

  test("open and rename", async () => {
    expect(await cli(["thread", "open", t.id])).toBe(0);
    expect(daemon.requests[0]).toMatchObject({ method: "POST", path: `/v1/threads/${t.id}/open` });
    expect(await cli(["thread", "rename", t.id, "Fix cart"])).toBe(0);
    expect(daemon.requests[1]).toMatchObject({
      method: "PATCH",
      path: `/v1/threads/${t.id}`,
      body: { title: "Fix cart" },
    });
    expect(out.at(-1)).toContain('"Fix cart"');
  });

  test("takeover sends the confirmed processes; asks first, --yes when not at a terminal", async () => {
    expect(await cli(["thread", "takeover", t.id, "--yes"])).toBe(EXIT.error); // not open elsewhere: nothing sent
    expect(daemon.requests.some((r) => r.method === "POST")).toBe(false);
    t.openElsewhere = {
      pid: 210,
      pids: [210],
      sessionId: "s1",
      app: "Warp",
      duplicate: false,
      since: 1,
      processes: [{ pid: 210, started: "Tue Dec 15 01:00:00 2026" }],
    };
    expect(await cli(["thread", "takeover", t.id])).toBe(EXIT.usage); // non-interactive, no --yes
    expect(err.at(-1)).toContain("--yes");
    const asked: string[] = [];
    expect(
      await cli(["thread", "takeover", t.id], {
        confirm: async (q) => {
          asked.push(q);
          return false;
        },
      }),
    ).toBe(EXIT.error);
    expect(asked[0]).toContain("pid 210");
    expect(daemon.requests.some((r) => r.method === "POST")).toBe(false);
    expect(await cli(["thread", "takeover", t.id, "--yes"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/threads/${t.id}/takeover`,
      body: { processes: [{ pid: 210, started: "Tue Dec 15 01:00:00 2026" }] },
    });
  });

  test("handoff shows the text and asks; --yes sends it, and stops only a turn that was spoken of", async () => {
    expect(await cli(["thread", "handoff", t.id])).toBe(EXIT.usage);
    expect(await cli(["thread", "handoff", t.id, "--to", "codex", "--undo"])).toBe(EXIT.usage);
    expect(await cli(["thread", "handoff", t.id, "--to", "codex"])).toBe(EXIT.usage); // nobody to ask
    expect(out.join("\n")).toContain("ALL OF THE TEXT");
    const no = async (q: string) => {
      expect(q).toContain("OpenAI");
      return false;
    };
    expect(await cli(["thread", "handoff", t.id, "--to", "codex"], { confirm: no })).toBe(EXIT.error);
    expect(daemon.requests.some((r) => r.method === "POST")).toBe(false);
    expect(await cli(["thread", "handoff", t.id, "--to", "codex", "--note", "Quickly", "--yes"])).toBe(0);
    expect(daemon.requests.at(-1)?.body).toEqual({ to: "codex", digest: "d1", note: "Quickly" });
    expect(out.at(-1)).toBe(`${t.id} continues with codex`);
    t.status = "working";
    expect(await cli(["thread", "handoff", t.id, "--to", "codex", "--yes"])).toBe(0);
    expect(err.at(-1)).toContain("still working");
    expect(daemon.requests.at(-1)?.body).toEqual({ to: "codex", digest: "d1", stopWork: true });
    expect(await cli(["thread", "handoff", t.id, "--undo"])).toBe(0);
    expect(daemon.requests.at(-1)).toMatchObject({ method: "POST", path: `/v1/threads/${t.id}/handoff/undo` });
  });

  test("in an agent's shell every request says so; a person's says nothing", async () => {
    const from = async (env: Record<string, string>) => {
      await cli(["thread", "list"], { env: { ...daemon.env, ...env } });
      return daemon.requests.at(-1)?.agent;
    };
    expect(await from({})).toBeUndefined();
    expect(await from({ CLAUDECODE: "1" })).toBe("claude");
    expect(await from({ CODEX_THREAD_ID: "x" })).toBe("codex");
  });

  test("move: --top-level un-nests, --under nests; exactly one of them", async () => {
    expect(await cli(["thread", "move", t.id, "--top-level"])).toBe(0);
    expect(daemon.requests[0]).toMatchObject({ method: "PATCH", body: { parentThreadId: null } });
    expect(out.at(-1)).toBe(`${t.id} is now top level`);
    const other = makeThread(t.projectId, { title: "Other" });
    daemon.state.threads.push(other);
    expect(await cli(["thread", "move", t.id, "--under", other.id])).toBe(0);
    expect(daemon.requests[1]).toMatchObject({ method: "PATCH", body: { parentThreadId: other.id } });
    expect(out.at(-1)).toBe(`${t.id} is now under ${other.id}`);
    expect(await cli(["thread", "move", t.id])).toBe(EXIT.usage);
    expect(await cli(["thread", "move", t.id, "--top-level", "--under", other.id])).toBe(EXIT.usage);
  });

  test("daemon errors are reported with their message", async () => {
    expect(await cli(["thread", "rm", `thr_${"z".repeat(26)}`])).toBe(EXIT.error);
    expect(err.at(-1)).toBe("ccx: unknown thread");
  });
});

describe("lanes (ADR 0003)", () => {
  test("lists all lanes or a thread's; --json; workspace projects are labelled", async () => {
    const p = makeProject({ name: "acme", repoPath: "/src/acme", kind: "workspace" });
    const t = makeThread(p.id, { title: "login", cwd: "/src/acme" });
    daemon.state.projects.push(p);
    daemon.state.threads.push(t);
    const lane = {
      id: "lane_0123456789abcdef",
      projectId: p.id,
      threadId: t.id,
      repo: "/src/acme/api",
      branch: "feat/login",
      base: "main",
      worktreePath: "/src/acme/.worktrees/api-login",
      head: "a".repeat(40),
      dirty: true,
    };
    daemon.lanes.push(lane, { ...lane, id: "lane_fedcba9876543210", threadId: undefined, worktreePath: "/x" });

    expect(await cli(["lanes"])).toBe(0);
    expect(out.join("\n")).toContain(`lane_0123456789abcdef  api  feat/login * (from main)  aaaaaaaa  ${t.id}`);
    expect(out.join("\n")).toContain("unattributed");
    out = [];
    expect(await cli(["lanes", "login", "--json"])).toBe(0);
    expect(JSON.parse(out[0] as string)).toEqual([lane]);
    expect(daemon.requests.at(-1)).toMatchObject({ path: "/v1/lanes", query: `?threadId=${t.id}` });
    expect(await cli(["project", "list"])).toBe(0);
    expect(out.at(-1)).toContain("[workspace]");
  });
});

describe("auth and connectivity", () => {
  test("every request carries the bearer token; a wrong token is reported without leaking it", async () => {
    expect(await cli(["project", "list"])).toBe(0); // the fake daemon 401s anything else
    const bad = "b".repeat(43);
    await Bun.write(join(daemon.env.CCX_HOME as string, "token"), bad);
    expect(await cli(["project", "list"])).toBe(EXIT.error);
    expect(err.at(-1)).toContain("unauthorized");
    expect(err.join("\n")).not.toContain(bad);
    expect(err.join("\n")).not.toContain(daemon.token);
  });

  test("missing token file and unreachable daemon exit 69", async () => {
    const env = { CCX_HOME: tempDir("empty-"), CCX_DAEMON_URL: daemon.url };
    expect(await cli(["thread", "list"], { env })).toBe(EXIT.unavailable);
    expect(err.at(-1)).toContain("no token at");
    daemon.stop();
    expect(await cli(["thread", "list"])).toBe(EXIT.unavailable);
    expect(err.at(-1)).toContain(`daemon not reachable at ${daemon.url}`);
  });

  test("CCX_DAEMON_URL must be loopback http, so the token never leaves the Mac; default is CCX_PORT", async () => {
    const seen: string[] = [];
    for (const url of ["file:///etc", "https://example.com", "http://10.0.0.1:47800", "http://u:p@127.0.0.1:1"]) {
      const spy = async (input: string) => {
        seen.push(input);
        return Response.json({});
      };
      expect(await cli(["thread", "list"], { env: { ...daemon.env, CCX_DAEMON_URL: url }, fetch: spy })).toBe(
        EXIT.usage,
      );
    }
    expect(seen).toEqual([]);
    expect(err.at(-1)).toContain("loopback");
    for (const url of ["http://127.0.0.1:47800", "http://localhost:47800", "http://[::1]:47800"]) {
      expect(daemonUrl({ CCX_DAEMON_URL: url })).toBe(url);
    }
    const fetch = async (input: string) => {
      seen.push(input);
      return Response.json({
        seq: 0,
        projects: [],
        threads: [],
        sessions: [],
        agents: [],
        statuslines: [],
        permissions: [],
      });
    };
    expect(await cli(["thread", "list"], { env: { CCX_HOME: daemon.env.CCX_HOME, CCX_PORT: "4999" }, fetch })).toBe(0);
    expect(seen).toEqual(["http://127.0.0.1:4999/v1/state"]);
  });
});

describe("token", () => {
  test("prints the token itself; the path only with --path", async () => {
    const path = join(daemon.env.CCX_HOME as string, "token");
    expect(await cli(["token"])).toBe(0);
    expect(out).toEqual([daemon.token]);
    expect(err).toEqual([]);
    expect(await cli(["token", "--path"])).toBe(0);
    expect(out[1]).toBe(path);
  });

  test("warns about loose permissions and missing files", async () => {
    chmodSync(join(daemon.env.CCX_HOME as string, "token"), 0o644);
    expect(await cli(["token"])).toBe(0);
    expect(err[0]).toContain("mode 644");
    const home = join(tempDir("h-"), "x");
    mkdirSync(home);
    expect(await cli(["token", "--path"], { env: { CCX_HOME: home } })).toBe(0);
    expect(err[1]).toContain("not created yet");
    expect(await cli(["token"], { env: { CCX_HOME: home } })).toBe(EXIT.unavailable);
  });
});

describe("watch", () => {
  test("snapshot first, then one line per event within 1s; --json; exits 0 on abort", async () => {
    const p = makeProject();
    const t = makeThread(p.id);
    daemon.state.projects.push(p);
    daemon.state.threads.push(t);
    const ac = new AbortController();
    const done = cli(["watch"], { signal: ac.signal });
    await until(() => out.length === 1);
    expect(out[0]).toContain("snapshot");
    expect(out[0]).toContain("1 projects, 1 threads");

    const sent = Date.now();
    daemon.emit("thread.status", statusEvent(t.id, "idle", "working"), t.id);
    await until(() => out.length === 2);
    expect(Date.now() - sent).toBeLessThan(1000);
    expect(out[1]).toContain(`thread.status        ${t.id}`);
    expect(out[1]).toContain("idle → working");
    ac.abort();
    expect(await done).toBe(0);

    out = [];
    const ac2 = new AbortController();
    const done2 = cli(["watch", "--json"], { signal: ac2.signal });
    await until(() => out.length === 1);
    daemon.emit("thread.status", statusEvent(t.id, "working", "needs_input"), t.id);
    await until(() => out.length === 2);
    expect(JSON.parse(out[1] as string)).toMatchObject({
      type: "thread.status",
      threadId: t.id,
      payload: { status: "needs_input" },
    });
    ac2.abort();
    expect(await done2).toBe(0);
  });

  test("reconnects with ?since=<lastSeq> after a drop and skips replayed duplicates", async () => {
    const ac = new AbortController();
    const done = cli(["watch", "--json"], { signal: ac.signal });
    await until(() => out.length === 1);
    daemon.emit("thread.deleted", { threadId: "thr_a" }, "thr_a");
    await until(() => out.length === 2);
    daemon.dropSockets();
    await until(() => daemon.wsConnects.length === 2);
    expect(daemon.wsConnects.map((c) => c.since)).toEqual([null, "1"]);
    expect(err.join("\n")).toContain("reconnecting");
    await until(() => out.length === 3); // fresh snapshot from the fake (it does not replay)
    daemon.emit("thread.deleted", { threadId: "thr_b" }, "thr_b");
    await until(() => out.length === 4);
    expect(out.map((l) => JSON.parse(l).type)).toEqual(["snapshot", "thread.deleted", "snapshot", "thread.deleted"]);
    ac.abort();
    expect(await done).toBe(0);
  });

  test("first connection failure explains itself (auth, daemon down)", async () => {
    await Bun.write(join(daemon.env.CCX_HOME as string, "token"), "w".repeat(43));
    expect(await cli(["watch"])).toBe(EXIT.error);
    expect(err.at(-1)).toContain("unauthorized");
    daemon.stop();
    expect(await cli(["watch"])).toBe(EXIT.unavailable);
  });

  test("--since is validated and forwarded", async () => {
    expect(await cli(["watch", "--since", "abc"])).toBe(EXIT.usage);
    const ac = new AbortController();
    const done = cli(["watch", "--since", "0"], { signal: ac.signal });
    await until(() => daemon.wsConnects.length === 1);
    expect(daemon.wsConnects[0]?.since).toBe("0");
    ac.abort();
    expect(await done).toBe(0);
  });
});
