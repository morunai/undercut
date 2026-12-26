/**
 * A daemon of its own with the real Claude Code and a local model (opt-in tests; CCX_TEST_CLAUDE is the program).
 *
 * Nothing leaves the machine and nothing of the user's is read: HOME and Claude Code's config are temp folders, tmux
 * has a socket of its own (real-daemon.ts).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptRequest, StateSnapshot, Thread, ThreadStatus, TranscriptMessage } from "@ccx/protocol";
import { tempDir, testTmuxSocket } from "../../src/testing";
import { startFakeModel } from "./fake-model";
import { freeUrl, realDaemon, until } from "./real-daemon";

export { until } from "./real-daemon";

const KEY = "sk-ant-test-000000000000";

/**
 * Claude Code's config in the home `root`, with `repo` trusted and nothing that covers the prompt. Returns the
 * environment that sends it there, and to the local model.
 */
export function claudeHome(root: string, repo: string, modelUrl: string, moreModels?: string[]) {
  const config = join(root, ".claude");
  mkdirSync(join(config, "projects"), { recursive: true });
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      hasSeenAutoDefaultNudge: true, // an offer that would cover the prompt
      theme: "dark",
      // What an account is offered beside the usual ones.
      additionalModelOptionsCache: moreModels?.map((value) => ({ value, label: value, description: "Another one" })),
      customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
      projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }),
  );
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      permissions: { defaultMode: "default", allow: ["Bash(sleep:*)", "Bash(exit:*)", "Write"] },
      skipDangerousModePermissionPrompt: true, // its warning was accepted before
    }),
  );
  return {
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: KEY,
    ANTHROPIC_BASE_URL: modelUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

export async function startRealClaude(
  claude: string,
  name: string,
  opts: { path?: string; main?: string; moreModels?: string[] } = {},
) {
  const socket = `${testTmuxSocket()}-${name}`;
  const root = realpathSync(tempDir(`${name}-`));
  const repo = join(root, "repo");
  const url = await freeUrl();
  const model = startFakeModel();
  mkdirSync(repo);
  const env = {
    PATH: opts.path ?? process.env.PATH,
    HOME: root,
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    CCX_HOME: join(root, "ccx"),
    CCX_PORT: new URL(url).port,
    CCX_TMUX_SOCKET: socket,
    CCX_TAILSCALE: "off",
    CCX_CLAUDE_BIN: claude,
    CCX_CODEX_BIN: "/usr/bin/false",
    ...claudeHome(root, repo, model.url, opts.moreModels),
    // Claude Code looks for an editor on PATH and would open the user's (/keybindings, /memory).
    EDITOR: "true",
    VISUAL: "true",
  };
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout;
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");

  const { api, mac, phone, clients, tmux, start, stopDaemon, log } = realDaemon({
    url,
    log: join(root, "daemon.log"),
    env,
    ...(opts.main ? { main: opts.main } : {}),
  });

  async function close(): Promise<void> {
    await stopDaemon();
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    await Bun.sleep(1000); // a Claude Code that ends still writes its logs, and the folder is removed next
    model.stop();
  }

  /** A thread that exists, as its clients see it and as a person at the terminal does. */
  function thread(id: string, pane: string) {
    const screen = () => tmux("capture-pane", "-p", "-t", pane);
    return {
      id,
      pane,
      screen,
      statuses: (from = 0) => phone.statuses(id, from),
      key: (...keys: string[]) => tmux("send-keys", "-t", pane, ...keys),
      type: (text: string) => tmux("send-keys", "-t", pane, "-l", text),
      tty: () => tmux("display-message", "-p", "-t", pane, "#{pane_tty}").trim().replace("/dev/", ""),
      ready: async () => {
        await until(() => /^❯/m.test(screen()), "Claude Code is ready").catch((err) => {
          throw new Error(`${err.message}\n${screen()}`);
        });
        await until(() => phone.events.some((e) => e.type === "session.started" && e.threadId === id), "its session");
        await Bun.sleep(500); // it takes input a moment after it draws the box
      },
      /** Both clients have been told; how long that took. */
      is: (s: ThreadStatus, ms?: number) =>
        until(() => clients.every((c) => c.thread(id)?.status === s), s, ms).catch((err) => {
          throw new Error(`${err.message}, is ${clients.map((c) => c.thread(id)?.status)}\n${screen()}`);
        }),
      /** No client shows a working line. */
      quiet: (ms = 1500) => until(() => clients.every((c) => !c.showsWorkingLine(id)), "no working line", ms),
      now: async () => (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === id) as Thread,
      send: (text: string, extra: Partial<PromptRequest> = {}) =>
        api("POST", `/v1/threads/${id}/prompt`, { text, ...extra }),
      /** Sends a prompt and waits until both clients saw its turn begin and end. */
      turn: async (text: string) => {
        const at = Date.now();
        const sent = await api("POST", `/v1/threads/${id}/prompt`, { text });
        if (sent.httpStatus !== 200) throw new Error(`"${text}" refused: ${JSON.stringify(sent)}\n${screen()}`);
        await until(
          () =>
            clients.every((c) => {
              const s = c.statuses(id, at);
              return s.includes("working") && s.at(-1) === "idle";
            }),
          `the turn of "${text}"`,
        ).catch((err) => {
          throw new Error(`${err.message}: ${clients.map((c) => c.statuses(id, at))}\n${screen()}`);
        });
      },
      stop: () => api("POST", `/v1/threads/${id}/interrupt`),
      patch: (body: object) => api("PATCH", `/v1/threads/${id}`, body),
      said: async () =>
        (await api<{ messages: TranscriptMessage[] }>("GET", `/v1/threads/${id}/transcript`)).messages.flatMap((m) =>
          m.kind === "user" ? [m.text] : [],
        ),
    };
  }

  await start();
  const created = await api("POST", "/v1/projects", { repoPath: repo });
  const projectId = ((created.project as { id: string } | undefined)?.id ?? created.id) as string;

  return {
    api,
    model,
    mac,
    phone,
    repo,
    git,
    projectId,
    tmux,
    thread,
    start,
    stopDaemon,
    close,
    log,
    /** A new thread with Claude Code at its prompt. */
    open: async (body: object = {}) => {
      const made = await api<{ thread: Thread }>("POST", "/v1/threads", { projectId, ...body });
      const t = thread(made.thread.id, made.thread.tmuxPaneId as string);
      await t.ready();
      return t;
    },
    read: (text: string) => until(() => model.asked.some((a) => a.includes(text)), `${text} read`),
  };
}

export type RealClaude = Awaited<ReturnType<typeof startRealClaude>>;
