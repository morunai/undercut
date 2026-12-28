/**
 * End-to-end (SPEC §9 M2, plus the integrated M2 tracks): a real daemon on an ephemeral 127.0.0.1 port with a
 * temp CCX_HOME, a temp Claude projects dir, the private tmux socket and the fake claude, driven through the
 * `ccx` CLI and the raw hook routes the hook scripts use.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  PermissionHookOutput,
  PermissionRequest,
  Project,
  StateSnapshot,
  Thread,
  ThreadChangesResponse,
  ThreadFolderResponse,
  TranscriptPage,
} from "@ccx/protocol";
import { runCli } from "../src/cli/run";
import { type Daemon, startDaemon } from "../src/daemon";
import type { BusEvent } from "../src/events";
import { fakeClaudeBin, tempDir, testTmuxSocket } from "../src/testing";
import { createTmux } from "../src/tmux";

setDefaultTimeout(60_000);

const socket = testTmuxSocket();
const tmux = createTmux({ socket, sessionName: "ccx" });
const root = realpathSync(tempDir("e2e-"));
const ccxHome = join(root, "ccx-home");
const projectsDir = join(root, "claude-projects");
mkdirSync(projectsDir);
const daemonEnv = {
  ...process.env,
  CCX_HOME: ccxHome,
  CCX_PORT: "",
  CCX_CLAUDE_BIN: fakeClaudeBin(),
  CCX_CLAUDE_PROJECTS_DIR: projectsDir,
};
const daemonOpts = { env: daemonEnv, port: 0, bind: { tailscale: false }, log: () => {}, paneMonitorMs: 100 } as const;
let daemon: Daemon | undefined;

afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function newRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), name);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

async function ccx(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const env = { HOME: process.env.HOME, CCX_HOME: ccxHome, CCX_DAEMON_URL: daemon?.url };
  const code = await runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, { env, cwd: root });
  return { code, out, err };
}

async function ccxJson<T>(...argv: string[]): Promise<T> {
  const r = await ccx(...argv, "--json");
  expect(r.err).toEqual([]);
  expect(r.code).toBe(0);
  return JSON.parse(r.out.at(-1) as string) as T;
}

/** What ccx-hook does: raw stdin to /v1/hooks/<event> with the thread header. */
async function hook(event: string, threadId: string, payload: Record<string, unknown>): Promise<Response> {
  return fetch(`${daemon?.url}/v1/hooks/${event}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon?.config.token}`,
      "content-type": "application/json",
      "x-ccx-thread-id": threadId,
    },
    body: JSON.stringify(payload),
  });
}

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${daemon?.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon?.config.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

const screen = async (id: string) => (await tmux.capture(id, { scrollback: 50 })).replace(/\n/g, "");

async function until(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

test("M2: create/list/fork/delete via the CLI, status in `ccx watch` < 1s, recovery after tmux kill-server", async () => {
  daemon = await startDaemon(daemonOpts);
  expect(daemon.server.urls).toEqual([daemon.url]);
  const repoA = newRepo("alpha");
  const repoB = newRepo("beta");

  // 2 projects
  const pa = await ccxJson<Project>("project", "add", repoA);
  const pb = await ccxJson<Project>("project", "add", repoB, "--name", "Beta");
  expect([pa.name, pb.name]).toEqual(["alpha", "Beta"]);

  // 3 threads (one with an initial prompt). claude gets ccx's hooks through --settings (marker env set).
  const t1 = (await ccxJson<{ thread: Thread }>("thread", "new", "alpha", "Auth flow", "--prompt", "add login")).thread;
  const t2 = (await ccxJson<{ thread: Thread }>("thread", "new", pa.id, "Cart fix")).thread;
  const t3 = (await ccxJson<{ thread: Thread }>("thread", "new", "Beta", "Docs")).thread;
  await until(async () => (await screen(t1.id)).includes("add login"));
  const launchSettings = join(ccxHome, "launch-settings.json");
  expect(existsSync(launchSettings)).toBe(true);
  expect(await screen(t1.id)).toContain(`--settings ${launchSettings}`);
  expect(await screen(t1.id)).toContain("hooks: 1");
  expect(t1.tmuxPaneId).toMatch(/^%\d+$/);

  // 1 fork (needs the parent's session, registered by the SessionStart hook, with a first message: its transcript
  // exists); D4 preassigned session id.
  expect(
    (await hook("SessionStart", t1.id, { session_id: "sess-t1", source: "startup", cwd: t1.worktreePath })).status,
  ).toBe(204);
  mkdirSync(join(projectsDir, "-tmp-alpha"), { recursive: true });
  writeFileSync(join(projectsDir, "-tmp-alpha", "sess-t1.jsonl"), "");
  // The MCP config claude is given comes back if something removed it (`ccx uninstall --apply`).
  rmSync(join(ccxHome, "mcp.json"));
  const fork = (await ccxJson<{ thread: Thread }>("thread", "fork", t1.id, "--name", "try redis")).thread;
  expect(existsSync(join(ccxHome, "mcp.json"))).toBe(true);
  expect(fork).toMatchObject({ kind: "fork", parentThreadId: t1.id });
  expect(fork.pendingSessionId).toBeDefined();
  await until(async () =>
    (await screen(fork.id)).includes(`--resume sess-t1 --fork-session --session-id ${fork.pendingSessionId}`),
  );

  const list = await ccx("thread", "list");
  expect(list.code).toBe(0);
  expect(list.out.join("\n")).toContain("↳");

  // Status change shows up in `ccx watch --json` within 1s.
  const watchOut: string[] = [];
  const stopWatch = new AbortController();
  const watching = runCli(
    ["watch", "--json"],
    { out: (l) => watchOut.push(l), err: () => {} },
    { env: { CCX_HOME: ccxHome, CCX_DAEMON_URL: daemon.url }, signal: stopWatch.signal },
  );
  await until(() => watchOut.some((l) => (JSON.parse(l) as { type: string }).type === "snapshot"));
  await hook("SessionStart", t2.id, { session_id: "sess-t2", source: "startup", cwd: t2.worktreePath });
  const sent = performance.now();
  await hook("UserPromptSubmit", t2.id, { session_id: "sess-t2", prompt: "fix the cart" });
  await until(() =>
    watchOut.some((l) => {
      const e = JSON.parse(l) as BusEvent;
      return e.type === "thread.status" && e.threadId === t2.id && e.payload.status === "working";
    }),
  );
  expect(performance.now() - sent).toBeLessThan(1000);
  await hook("Notification", t2.id, { session_id: "sess-t2", notification_type: "permission_prompt" });
  await until(() => watchOut.some((l) => l.includes('"status":"needs_input"')));
  stopWatch.abort();
  expect(await watching).toBe(0);

  // Delete (branch has no commits → merged → no force needed).
  const rm = await ccx("thread", "rm", t3.id);
  expect(rm.code).toBe(0);
  expect(await tmux.hasWindow(t3.id)).toBe(false);

  // Crash: tmux server dies, daemon restarts.
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  await daemon.stop();
  daemon = await startDaemon(daemonOpts);
  expect(daemon.recovery.windowsRecreated.sort()).toEqual([t1.id, t2.id, fork.id].sort());

  const threads = await ccxJson<Thread[]>("thread", "list");
  expect(threads.map((t) => t.id).sort()).toEqual([t1.id, t2.id, fork.id].sort());
  expect(threads.find((t) => t.id === fork.id)?.parentThreadId).toBe(t1.id);
  expect(threads.find((t) => t.id === t1.id)?.activeSessionId).toBe("sess-t1");
  expect(threads.find((t) => t.id === t2.id)?.status).toBe("dormant"); // was needs_input; claude died

  const windows = (await tmux.listWindows()).map((w) => w.name).sort();
  expect(windows).toEqual([t1.id, t2.id, fork.id].sort());
  for (const id of windows) {
    await until(async () => (await screen(id)).includes("waiting for tab to open"));
    expect(await screen(id)).not.toContain("fake-claude"); // claude was NOT launched (D29 lazy placeholder)
  }

  // Opening a thread releases its placeholder once: claude resumes the latest session.
  expect((await ccx("thread", "open", t1.id)).code).toBe(0);
  await until(async () => (await screen(t1.id)).includes("fake-claude args:"));
  expect(await screen(t1.id)).toContain("--resume sess-t1");
  expect(await screen(t2.id)).not.toContain("fake-claude");
  await until(async () => (await ccxJson<Thread[]>("thread", "list")).find((t) => t.id === t1.id)?.status === "idle");

  // Where its terminal is, for the paths it prints.
  const where = await api<ThreadFolderResponse>("GET", `/v1/threads/${t1.id}/folder`);
  expect(where.body.folder).toBe(realpathSync(t1.worktreePath as string));
  expect((await api("GET", "/v1/threads/thr_none/folder")).status).toBe(404);
});

test("permission long-poll: hook waits, any authenticated client decides once, the hook prints the decision", async () => {
  if (!daemon) throw new Error("daemon not started");
  const t1 = (await ccxJson<Thread[]>("thread", "list")).find((t) => t.title === "Auth flow") as Thread;
  await hook("SessionStart", t1.id, { session_id: "sess-t1", source: "resume", cwd: t1.worktreePath });
  const waiting = hook("PermissionRequest", t1.id, {
    session_id: "sess-t1",
    tool_name: "Bash",
    tool_input: { command: "rm -rf build" },
    permission_mode: "default",
  });
  let pending: PermissionRequest | undefined;
  await until(async () => {
    pending = (await api<StateSnapshot>("GET", "/v1/state")).body.permissions[0];
    return pending !== undefined;
  });
  const card = pending as PermissionRequest;
  expect(card).toMatchObject({ threadId: t1.id, toolName: "Bash", status: "pending" });
  expect(card.id).toMatch(/^prm_/);

  const wrong = await api("POST", `/v1/permissions/${card.id}`, {
    decision: "allow",
    threadId: t1.id,
    inputDigest: "0".repeat(64),
  });
  expect(wrong.status).toBe(409); // bound to the digest the phone displayed
  const ok = await api("POST", `/v1/permissions/${card.id}`, {
    decision: "allow",
    threadId: t1.id,
    inputDigest: card.inputDigest,
  });
  expect(ok.status).toBe(200);
  const res = await waiting;
  expect(res.status).toBe(200);
  expect((await res.json()) as PermissionHookOutput).toEqual({
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
  });
  const again = await api("POST", `/v1/permissions/${card.id}`, {
    decision: "deny",
    threadId: t1.id,
    inputDigest: card.inputDigest,
  });
  expect(again.status).toBe(409); // one-shot

  // Q6: a session without CCX_THREAD_ID outside every project gets no card and an immediate `{}`.
  const unmanaged = await fetch(`${daemon.url}/v1/hooks/PermissionRequest`, {
    method: "POST",
    headers: { authorization: `Bearer ${daemon.config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ session_id: "sess-outside", cwd: "/", tool_name: "Bash", tool_input: { command: "ls" } }),
  });
  expect(await unmanaged.json()).toEqual({});
});

test("transcript route pages the session's jsonl (D2 locate, D7 chain)", async () => {
  const t1 = (await ccxJson<Thread[]>("thread", "list")).find((t) => t.title === "Auth flow") as Thread;
  const dir = join(projectsDir, "-tmp-alpha");
  mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  writeFileSync(
    join(dir, "sess-t1.jsonl"),
    `${[
      {
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: "sess-t1",
        timestamp: ts,
        message: { role: "user", content: "add login" },
      },
      {
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "sess-t1",
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n")}\n`,
  );
  const page = await api<TranscriptPage>("GET", `/v1/threads/${t1.id}/transcript`);
  expect(page.status).toBe(200);
  expect(page.body.sessionId).toBe("sess-t1");
  expect(page.body.messages.length).toBeGreaterThanOrEqual(2);
});

test("ADR 0003: workspace project, claude at its root, an observed lane, its shell over the PTY bridge", async () => {
  const acme = join(root, "acme");
  mkdirSync(acme);
  for (const child of ["api", "web"]) {
    const dir = join(acme, child);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), child);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "init");
  }
  const project = await ccxJson<Project>("project", "add", acme);
  expect(project.kind).toBe("workspace");
  const created = await ccxJson<{ thread: Thread }>("thread", "new", acme, "login everywhere");
  const thread = created.thread;
  expect(thread.cwd).toBe(acme);
  expect(thread.worktreePath).toBeUndefined();
  await until(async () => (await screen(thread.id)).includes(`fake-claude cwd: ${acme}`));

  // The session creates a lane; its PostToolUse hook triggers a scan that attributes it to the thread.
  const lanePath = join(acme, ".worktrees", "api-login");
  git(join(acme, "api"), "worktree", "add", "-q", "-b", "feat/login", lanePath);
  const command = `git -C api worktree add -b feat/login ${lanePath}`;
  const post = await hook("PostToolUse", thread.id, {
    session_id: "ws-1",
    cwd: acme,
    tool_name: "Bash",
    tool_input: { command },
  });
  expect(post.status).toBe(204);
  await until(async () => (await api<{ lanes: { threadId?: string }[] }>("GET", "/v1/lanes")).body.lanes.length === 1);
  const lanes = await ccxJson<{ id: string; threadId?: string; worktreePath: string; branch: string }[]>(
    "lanes",
    thread.id,
  );
  expect(lanes).toMatchObject([{ threadId: thread.id, worktreePath: lanePath, branch: "feat/login" }]);
  // A finished turn stays unread until an app says it showed the thread.
  const unread = async () =>
    (await api<StateSnapshot>("GET", "/v1/state")).body.threads.find((t) => t.id === thread.id)?.unread;
  await hook("Stop", thread.id, { session_id: "ws-1", last_assistant_message: "Lane ready.\n\n**Merge it?**" });
  await until(async () => (await unread())?.text === "Merge it?");
  expect((await api("PATCH", `/v1/threads/${thread.id}`, { read: true })).status).toBe(200);
  expect(await unread()).toBeUndefined();
  const laneId = lanes[0]?.id as string;
  expect((await api<StateSnapshot>("GET", "/v1/state")).body.lanes?.map((l) => l.id)).toEqual([laneId]);

  // A shell (not claude) in the lane, attached through the same PTY bridge the apps use.
  const shell = await api<{ created: boolean }>("POST", `/v1/lanes/${laneId}/shell`);
  expect(shell).toMatchObject({ status: 200, body: { created: true } });
  const ws = new WebSocket(`${daemon?.url.replace("http:", "ws:")}/v1/lanes/${laneId}/pty?cols=80&rows=24`, {
    headers: { authorization: `Bearer ${daemon?.config.token}` },
  } as unknown as string[]);
  const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
    ws.onmessage = (m) => {
      if (typeof m.data === "string") resolve(JSON.parse(m.data));
    };
    ws.onerror = () => reject(new Error("lane pty failed"));
    setTimeout(() => reject(new Error("lane pty timed out")), 10_000);
  });
  expect(ready).toMatchObject({ type: "ready", threadId: laneId });
  ws.close();
  // Deleting the thread never touches the lane.
  expect((await ccx("thread", "rm", thread.id, "--force")).code).toBe(0);
  expect(existsSync(lanePath)).toBe(true);
});

test("stopping the daemon never touches tmux: windows and claude survive, a restart adopts them", async () => {
  const before = (await tmux.listWindows()).map((w) => `${w.name}:${w.panePid}`).sort();
  await daemon?.stop();
  expect((await tmux.listWindows()).map((w) => `${w.name}:${w.panePid}`).sort()).toEqual(before);
  daemon = await startDaemon(daemonOpts);
  expect(daemon.recovery.windowsRecreated).toEqual([]);
  expect((await tmux.listWindows()).map((w) => `${w.name}:${w.panePid}`).sort()).toEqual(before);
});

test("groups: HTTP routes, the CLI, a fork following its root, and the state snapshot", async () => {
  const repo = newRepo("gamma");
  const other = newRepo("delta");
  const p = await ccxJson<Project>("project", "add", repo);
  const q = await ccxJson<Project>("project", "add", other);
  const auth = await api<{ group: { id: string; order: number; color: string } }>(
    "POST",
    `/v1/projects/${p.id}/groups`,
    { name: "Auth" },
  );
  expect(auth.status).toBe(201);
  expect(auth.body.group).toMatchObject({ order: 0, color: "violet" });
  expect((await api("POST", `/v1/projects/${p.id}/groups`, { name: "AUTH" })).status).toBe(409);
  expect((await api("POST", `/v1/projects/${p.id}/groups`, { name: "x", color: "red" })).status).toBe(400);
  expect((await ccx("group", "add", "gamma", "Cart", "--color", "teal")).code).toBe(0);
  const foreign = (await api<{ group: { id: string } }>("POST", `/v1/projects/${q.id}/groups`, { name: "Elsewhere" }))
    .body.group;

  const t = (await ccxJson<{ thread: Thread }>("thread", "new", "gamma", "Login", "--group", "Auth")).thread;
  expect(t.groupId).toBe(auth.body.group.id);
  // A fork made by the TUI and found later is nested: it joins its root's group.
  daemon?.threads.forkDetected({
    sessionId: "sess-gamma-fork",
    parentSessionId: "sess-gamma",
    parentThreadId: t.id,
    transcriptPath: join(projectsDir, "x", "sess-gamma-fork.jsonl"),
    cwd: repo,
    via: "background",
    method: "derived-from",
    at: Date.now(),
  });
  const fork = daemon?.store.listThreads({ parentThreadId: t.id })[0];
  expect(fork?.groupId).toBe(auth.body.group.id);

  expect((await api("PATCH", `/v1/threads/${t.id}`, { groupId: foreign.id })).status).toBe(400);
  expect((await ccx("thread", "group", t.id, "Cart")).code).toBe(0);
  const cart = (
    await api<{ groups: { id: string; name: string; order: number }[] }>("GET", `/v1/projects/${p.id}/groups`)
  ).body.groups;
  expect(cart.map((g) => [g.name, g.order])).toEqual([
    ["Auth", 0],
    ["Cart", 1],
  ]);
  const cartId = cart[1]?.id as string;
  expect(daemon?.store.getThread(fork?.id as string)?.groupId).toBe(cartId);
  const moved = await api<{ group: { order: number; collapsed: boolean } }>("PATCH", `/v1/groups/${cartId}`, {
    order: 0,
    collapsed: true,
  });
  expect(moved.body.group).toEqual(expect.objectContaining({ order: 0, collapsed: true }));
  const state = (await api<{ groups: { id: string; order: number }[] }>("GET", "/v1/state")).body;
  expect(state.groups.filter((g) => g.id === cartId || g.id === auth.body.group.id).map((g) => g.order)).toEqual([
    0, 1,
  ]);

  const del = await api<{ threadIds: string[] }>("DELETE", `/v1/groups/${cartId}`);
  expect(del.body.threadIds.sort()).toEqual([t.id, fork?.id as string].sort());
  expect(daemon?.store.getThread(t.id)?.groupId).toBeUndefined();
  // Deleting the project (and its threads) removes its groups.
  expect((await ccx("project", "rm", "gamma", "--force")).code).toBe(0);
  expect((await api<{ status: number }>("GET", `/v1/projects/${p.id}/groups`)).status).toBe(404);
  expect(daemon?.store.listGroups(p.id)).toEqual([]);
});

test("child terminals: create over HTTP, a phone-only PTY sizes it, listed in state, closed with the thread", async () => {
  const repo = newRepo("epsilon");
  await ccxJson<Project>("project", "add", repo);
  const t = (await ccxJson<{ thread: Thread }>("thread", "new", "epsilon", "Term host")).thread;
  const made = await api<{ terminal: { id: string; cwd: string; threadId: string } }>(
    "POST",
    `/v1/threads/${t.id}/terminals`,
    {},
  );
  expect(made.status).toBe(201);
  const term = made.body.terminal;
  expect(term).toMatchObject({ threadId: t.id, cwd: repo });
  expect((await api("POST", `/v1/threads/${t.id}/terminals`, { cwd: "/" })).status).toBe(400);

  // The files its work changed, read on request.
  writeFileSync(join(repo, "notes.md"), "one\ntwo\n");
  const changed = await api<ThreadChangesResponse>("GET", `/v1/threads/${t.id}/changes`);
  expect(changed.body.changes).toMatchObject({
    folder: repo,
    files: [{ path: "notes.md", added: 2, removed: 0, uncommitted: true }],
    uncommitted: { files: 1, added: 2, removed: 0 },
  });

  const ws = new WebSocket(
    `${daemon?.url.replace("http", "ws")}/v1/terminals/${term.id}/pty?cols=52&rows=19&role=viewer`,
    {
      headers: { authorization: `Bearer ${daemon?.config.token}` },
    } as unknown as string[],
  );
  ws.binaryType = "arraybuffer";
  const control: { type: string; role?: string }[] = [];
  let bytes = "";
  ws.onmessage = (e) => {
    if (typeof e.data === "string") control.push(JSON.parse(e.data));
    else bytes += Buffer.from(e.data as ArrayBuffer).toString("utf8");
  };
  await until(() => control.some((m) => m.type === "ready"));
  expect(control.find((m) => m.type === "ready")?.role).toBe("primary");
  const size = () =>
    spawnSync(
      "tmux",
      ["-L", socket, "display-message", "-p", "-t", `=ccx:=${term.id}`, "#{window_width}x#{window_height}"],
      {
        encoding: "utf8",
      },
    ).stdout.trim();
  await until(() => size() === "52x19");
  ws.send(new TextEncoder().encode("echo term-$((40+2))\r"));
  await until(() => bytes.includes("term-42"));
  ws.close();

  const renamed = await api<{ terminal: { title: string } }>("PATCH", `/v1/terminals/${term.id}`, {
    title: "Dev server",
  });
  expect(renamed.body.terminal.title).toBe("Dev server");
  const listed = await api<{ terminals: { id: string }[] }>("GET", `/v1/threads/${t.id}/terminals`);
  expect(listed.body.terminals.map((x) => x.id)).toEqual([term.id]);
  const state = (await api<StateSnapshot>("GET", "/v1/state")).body;
  expect(state.terminals?.some((x) => x.id === term.id)).toBe(true);

  const preview = await api<{ terminals?: { terminalId: string; running: boolean }[] }>(
    "GET",
    `/v1/threads/${t.id}/delete-preview`,
  );
  expect(preview.body.terminals).toEqual([expect.objectContaining({ terminalId: term.id, running: true })]);
  const deleted = await api<{ terminals?: { terminalId: string }[] }>("DELETE", `/v1/threads/${t.id}`);
  expect(deleted.body.terminals?.map((x) => x.terminalId)).toEqual([term.id]);
  expect((await tmux.listWindows()).some((w) => w.name === term.id)).toBe(false);
  expect((await api("GET", `/v1/threads/${t.id}/terminals`)).status).toBe(404);
});
