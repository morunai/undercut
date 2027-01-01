/** The daemon wires pull requests end to end: a new thread's branch, `gh` from its PATH, the snapshot. */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTES, type StateSnapshot, type Thread } from "@ccx/protocol";
import { type Daemon, startDaemon } from "../daemon";
import { tempDir, testTmuxSocket } from "../testing";

const socket = testTmuxSocket();
let daemon: Daemon | undefined;
afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

test("a thread's pull request is in the snapshot, read with the gh on the daemon's PATH", async () => {
  const root = realpathSync(tempDir("prd-"));
  const repo = join(root, "shop");
  mkdirSync(repo);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["commit", "-q", "--allow-empty", "-m", "init"],
    ["remote", "add", "origin", "git@github.com:acme/shop.git"],
  ]) {
    expect(spawnSync("git", ["-C", repo, ...args]).status).toBe(0);
  }
  const node = {
    number: 5,
    title: "Fix login",
    url: "https://github.com/acme/shop/pull/5",
    state: "OPEN",
    isDraft: false,
    headRefOid: "0",
    closedAt: null,
    headRepository: { nameWithOwner: "acme/shop" },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  };
  const repository = {
    nameWithOwner: "acme/shop",
    defaultBranchRef: { name: "main" },
    b0: { nodes: [node] },
    parent: null,
  };
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(root, "answer.json"), JSON.stringify({ data: { repository } }));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch '${root}/asked'\ncat '${root}/answer.json'\n`);
  chmodSync(join(bin, "gh"), 0o755);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CCX_HOME: join(root, "home"),
    CCX_PORT: "",
    CCX_TMUX_SOCKET: socket,
  };
  daemon = await startDaemon({ env, port: 0, bind: { tailscale: false }, log: () => {}, paneMonitorMs: 0 });
  const d = daemon;
  const req = async <T>(method: string, path: string, body?: unknown) => {
    const headers = { authorization: `Bearer ${d.config.token}`, "content-type": "application/json" };
    const res = await fetch(`${d.url}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return (await res.json()) as T;
  };
  expect(await req<StateSnapshot>("GET", ROUTES.state.path)).toMatchObject({ pullRequests: [], waits: [] });
  expect(existsSync(join(root, "asked"))).toBe(false);
  const made = await req<{ thread: Thread }>("POST", ROUTES.createThread.path, {
    repoPath: repo,
    title: "Fix login",
    branch: "fix-login",
  });
  let found: StateSnapshot["pullRequests"];
  for (let i = 0; i < 200 && !found?.length; i++) {
    await Bun.sleep(50);
    found = (await req<StateSnapshot>("GET", ROUTES.state.path)).pullRequests;
  }
  expect(found).toEqual([
    {
      threadId: made.thread.id,
      pullRequests: [
        {
          number: 5,
          title: "Fix login",
          url: "https://github.com/acme/shop/pull/5",
          state: "open",
          checks: "passed",
          repository: "acme/shop",
          branch: "fix-login",
        },
      ],
    },
  ]);
}, 30_000);
