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
import type {
  EventPayload,
  PermissionDecisionRequest,
  PermissionRequest,
  PromptRequest,
  StateSnapshot,
  Thread,
  ThreadStatus,
  TranscriptMessage,
  TranscriptPage,
} from "@ccx/protocol";
import { codexSocket } from "../../src/codex/launch";
import { tempDir, testTmuxSocket } from "../../src/testing";
import { startFakeCodexModel } from "./fake-codex-model";
import { startFakeModel } from "./fake-model";
import { claudeHome } from "./real-claude";
import { freeUrl, realDaemon, until } from "./real-daemon";

export async function startRealCodex(
  codex: string,
  name: string,
  opts: {
    /** false: the folder question comes first, as for a new user. Default: the test's folder is trusted. */
    trusted?: boolean;
    /** Threads of the real Claude Code too: its program. */
    claude?: string;
    /** More of config.toml: top-level settings, then `[tables]`. */
    settings?: readonly string[];
    tables?: readonly string[];
  } = {},
) {
  const socket = `${testTmuxSocket()}-${name}`;
  const root = realpathSync(tempDir(`${name}-`));
  const repo = join(root, "repo");
  const codexHome = join(root, ".codex");
  if (`${codexHome}/`.startsWith(`${userInfo().homedir}/.codex/`)) throw new Error("refusing the user's own Codex");
  const url = await freeUrl();
  const model = startFakeCodexModel();
  const claudeModel = startFakeModel();
  mkdirSync(repo);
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
    CCX_CLAUDE_BIN: opts.claude ?? "/usr/bin/false",
    CCX_CODEX_BIN: codex,
    CODEX_HOME: codexHome,
    CCX_TEST_MODEL_KEY: "none",
    ...(opts.claude ? claudeHome(root, repo, claudeModel.url) : {}),
    EDITOR: "true",
    VISUAL: "true",
  };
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
      ...(opts.settings ?? []),
      "[model_providers.test]",
      'name = "test"',
      `base_url = "${model.url}"`,
      'env_key = "CCX_TEST_MODEL_KEY"',
      'wire_api = "responses"',
      // An offer of a newer model that would hold the first prompt back.
      "[notice.model_migrations]",
      '"gpt-5.5" = "gpt-6-sol"',
      ...(opts.trusted === false ? [] : [`[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"']),
      ...(opts.tables ?? []),
      "",
    ].join("\n"),
  );
  const daemon = realDaemon({ url, log: join(root, "daemon.log"), env });
  const { api, tmux, clients, mac, phone } = daemon;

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

  /** A thread there is, with its window as it is now. */
  function follow(thread: Thread) {
    const { id, tmuxPaneId } = thread;
    const pane = tmuxPaneId as string;
    const screen = () => tmux("capture-pane", "-p", "-t", pane);
    return {
      id,
      pane,
      screen,
      key: (...keys: string[]) => tmux("send-keys", "-t", pane, ...keys),
      type: (text: string) => tmux("send-keys", "-t", pane, "-l", text),
      shows: (text: string | RegExp, ms?: number) =>
        until(() => (typeof text === "string" ? screen().includes(text) : text.test(screen())), String(text), ms).catch(
          (err) => {
            throw new Error(`${err.message}\n${screen()}`);
          },
        ),
      /** The terminal asks for an approval and takes a key: the card is there sooner. */
      asks: async () => {
        await until(() => screen().includes("Press enter to confirm"), "the terminal's question");
        await Bun.sleep(300);
      },
      /** The card apps have for what Codex asks. */
      card: async (ms?: number): Promise<PermissionRequest> => {
        let found: PermissionRequest | undefined;
        await until(
          async () => {
            const { permissions } = await api<StateSnapshot>("GET", "/v1/state");
            found = permissions.find((p) => p.threadId === id && p.status === "pending");
            return found;
          },
          "a card",
          ms,
        ).catch((err) => {
          throw new Error(`${err.message}\n${screen()}`);
        });
        return found as PermissionRequest;
      },
      /** What became of it. */
      outcome: (p: PermissionRequest) =>
        phone.events.flatMap((e) =>
          e.type === "permission.resolved" && e.payload.permission.id === p.id ? [e.payload.permission] : [],
        )[0],
      answer: (p: PermissionRequest, body: Partial<PermissionDecisionRequest>) =>
        api("POST", `/v1/permissions/${p.id}`, { threadId: id, inputDigest: p.inputDigest, ...body }),
      now: async () => (await api<StateSnapshot>("GET", "/v1/state")).threads.find((t) => t.id === id) as Thread,
      delete: () => api("DELETE", `/v1/threads/${id}`),
      /** Both clients have been told; how long that took. */
      is: (s: ThreadStatus, ms?: number) =>
        until(() => clients.every((c) => c.thread(id)?.status === s), s, ms).catch((err) => {
          throw new Error(`${err.message}, is ${clients.map((c) => c.thread(id)?.status)}\n${screen()}`);
        }),
      statuses: (from = 0) => phone.statuses(id, from),
      /** What the working line said, in order. */
      line: () =>
        mac.events.flatMap((e) =>
          e.type === "thread.activity" && e.threadId === id && e.payload.activity ? [e.payload.activity] : [],
        ),
      send: (text: string, extra: Partial<PromptRequest> = {}) =>
        api<{ delivery?: string; error?: { message: string } }>("POST", `/v1/threads/${id}/prompt`, {
          text,
          ...extra,
        }),
      /** Sends a prompt and waits for the end of its turn. */
      turn: async (text: string) => {
        // Counted, not timed: the end of the turn before may be of the same millisecond.
        const before = phone.statuses(id).length;
        const since = () => phone.statuses(id).slice(before);
        const sent = await api("POST", `/v1/threads/${id}/prompt`, { text });
        if (sent.httpStatus !== 200) throw new Error(`"${text}" refused: ${JSON.stringify(sent)}\n${screen()}`);
        await until(() => {
          return since().includes("working") && since().at(-1) === "idle";
        }, `the turn of "${text}"`).catch((err) => {
          throw new Error(`${err.message}: ${since()}\n${screen()}`);
        });
      },
      stop: () => api("POST", `/v1/threads/${id}/interrupt`),
      /** The chat as an app loads it. */
      chat: async (query = ""): Promise<TranscriptMessage[]> =>
        (await api<TranscriptPage>("GET", `/v1/threads/${id}/transcript${query}`)).messages,
      /** The chat as an app that only listens has it: every message once, in the order they came. */
      heard: () => {
        const seen = new Map<string, TranscriptMessage>();
        for (const e of phone.events) {
          if (e.type !== "transcript.appended" || e.threadId !== id) continue;
          for (const m of e.payload.messages) seen.set(`${m.uuid} ${m.kind}`, m);
        }
        return [...seen.values()];
      },
      live: () =>
        phone.events.flatMap((e): EventPayload<"transcript.partial">[] =>
          e.type === "transcript.partial" && e.threadId === id ? [e.payload] : [],
        ),
    };
  }

  await daemon.start();
  const { project } = await api<{ project: { id: string } }>("POST", "/v1/projects", { repoPath: repo });

  return {
    ...daemon,
    model,
    /** What Claude Code asks, with `claude`. */
    claudeModel,
    root,
    repo,
    env,
    projectId: project.id,
    commit: (message: string) => git("commit", "-q", "-m", message),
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
      return follow(made.thread);
    },
    follow,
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
      claudeModel.stop();
    },
  };
}

/** One line per message, for a look at a whole chat. */
export function outline(messages: readonly TranscriptMessage[]): string[] {
  return messages.map((m) => {
    switch (m.kind) {
      case "user":
        return `> ${m.text}`;
      case "assistant_text":
        return m.text;
      case "tool_use":
        return `${m.name} ${JSON.stringify(m.input)}`;
      case "tool_result":
        return `= ${m.isError ? "error " : ""}${m.content.trim()}`;
      case "system":
        return `${m.subtype}: ${m.text ?? ""}`;
      default:
        return m.kind;
    }
  });
}

export type RealCodex = Awaited<ReturnType<typeof startRealCodex>>;
