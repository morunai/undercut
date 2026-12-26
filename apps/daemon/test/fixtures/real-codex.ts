/**
 * A daemon of its own with the real Codex and a local model (opt-in tests; CCX_TEST_CODEX is the program).
 *
 * Nothing leaves the machine and nothing of the user's is read: HOME and CODEX_HOME are temp folders, the model provider
 * is the one below, no account is there or asked for, and tmux has a socket of its own (real-daemon.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { StateSnapshot, Thread } from "@ccx/protocol";
import { codexSocket } from "../../src/codex/launch";
import { tempDir, testTmuxSocket } from "../../src/testing";
import { startFakeCodexModel } from "./fake-codex-model";
import { freeUrl, realDaemon, until } from "./real-daemon";

export async function startRealCodex(
  codex: string,
  name: string,
  opts: {
    /** false: the folder question comes first, as for a new user. Default: the test's folder is trusted. */
    trusted?: boolean;
  } = {},
) {
  const socket = `${testTmuxSocket()}-${name}`;
  const root = realpathSync(tempDir(`${name}-`));
  const repo = join(root, "repo");
  const codexHome = join(root, ".codex");
  if (`${codexHome}/`.startsWith(`${userInfo().homedir}/.codex/`)) throw new Error("refusing the user's own Codex");
  const url = await freeUrl();
  const model = startFakeCodexModel();
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    CCX_HOME: join(root, "ccx"),
    CCX_PORT: new URL(url).port,
    CCX_TMUX_SOCKET: socket,
    CCX_TAILSCALE: "off",
    CCX_CLAUDE_BIN: "/usr/bin/false",
    CCX_CODEX_BIN: codex,
    CODEX_HOME: codexHome,
    CCX_TEST_MODEL_KEY: "none",
    EDITOR: "true",
    VISUAL: "true",
  };
  mkdirSync(repo);
  mkdirSync(codexHome);
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout;
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(
    join(codexHome, "config.toml"),
    [
      'model = "gpt-5.5"',
      'model_provider = "test"',
      "check_for_update_on_startup = false",
      "[model_providers.test]",
      'name = "test"',
      `base_url = "${model.url}"`,
      'env_key = "CCX_TEST_MODEL_KEY"',
      'wire_api = "responses"',
      // An offer of a newer model that would hold the first prompt back.
      "[notice.model_migrations]",
      '"gpt-5.5" = "gpt-6-sol"',
      ...(opts.trusted === false ? [] : [`[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"']),
      "",
    ].join("\n"),
  );
  const daemon = realDaemon({ url, log: join(root, "daemon.log"), env });
  const { api, tmux } = daemon;

  /** Pid of a thread's own server, once its window has started one. */
  function serverPid(id: string): number | undefined {
    const file = `${codexSocket(env.CCX_HOME, id)}.pid`;
    return existsSync(file) ? Number(readFileSync(file, "utf8")) : undefined;
  }

  /** Command lines of everything that runs on this test's sockets. */
  const left = () =>
    spawnSync("ps", ["-ww", "-axo", "pid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => line.includes(`unix://${env.CCX_HOME}`));

  await daemon.start();
  const { project } = await api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: repo });

  return {
    ...daemon,
    model,
    root,
    repo,
    env,
    projectId: project.id,
    serverPid,
    left,
    /** The id of the conversation Codex has kept that contains this. */
    conversation: (text: string): string | undefined => {
      const dir = join(codexHome, "sessions");
      const files = existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]) : [];
      const file = files.find((f) => f.endsWith(".jsonl") && readFileSync(join(dir, f), "utf8").includes(text));
      return /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(file ?? "")?.[1];
    },
    /** A new thread of Codex; resolves when it is made, not when Codex is ready. */
    open: async (body: object = {}) => {
      const made = await api<{ thread: Thread }>("POST", "/v1/threads", {
        projectId: project.id,
        agent: "codex",
        ...body,
      });
      if (made.httpStatus !== 201) throw new Error(`no thread: ${JSON.stringify(made)}`);
      const { id, tmuxPaneId } = made.thread;
      const pane = tmuxPaneId as string;
      const screen = () => tmux("capture-pane", "-p", "-t", pane);
      return {
        id,
        pane,
        screen,
        key: (...keys: string[]) => tmux("send-keys", "-t", pane, ...keys),
        type: (text: string) => tmux("send-keys", "-t", pane, "-l", text),
        shows: (text: string | RegExp, ms?: number) =>
          until(
            () => (typeof text === "string" ? screen().includes(text) : text.test(screen())),
            String(text),
            ms,
          ).catch((err) => {
            throw new Error(`${err.message}\n${screen()}`);
          }),
        now: async () => (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === id) as Thread,
        delete: () => api("DELETE", `/v1/threads/${id}`),
      };
    },
    /** The model was asked this by a user (not for a title). */
    read: (text: string) => until(() => model.asked.some((a) => a.user === text), `"${text.slice(0, 60)}" read`),
    close: async () => {
      await daemon.stopDaemon();
      spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
      // Hung up on with their windows. One in the middle of a turn would go on: it is this test's own, by its socket.
      await until(() => left().length === 0, "every Codex ended", 2000).catch(() => {
        for (const line of left()) spawnSync("kill", ["-9", line.trim().split(" ")[0] as string]);
      });
      model.stop();
    },
  };
}

export type RealCodex = Awaited<ReturnType<typeof startRealCodex>>;
