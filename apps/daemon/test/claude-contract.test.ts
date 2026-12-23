/**
 * What Undercut relies on in Claude Code and would lose without an error (docs/architecture/claude-code.md): the real
 * Claude Code against the local model, nothing leaves the machine.
 *
 *   bun run check:claude
 *
 * A test's name starts with the id its row has there.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Agent, PermissionRequest, Project, StateSnapshot, Thread, TranscriptMessage } from "@ccx/protocol";
import { PASSTHROUGH } from "../src/threads/terminal";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(60_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";

describe.skipIf(!claude)("what Undercut relies on in Claude Code", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "contract");
  });
  afterAll(() => on?.close());

  const state = () => on.api<StateSnapshot>("GET", "/v1/state");
  const agentsOf = async (id: string): Promise<Agent[]> => (await state()).agents.filter((a) => a.threadId === id);
  const messages = async (id: string) =>
    (await on.api<{ messages: TranscriptMessage[] }>("GET", `/v1/threads/${id}/transcript`)).messages;
  const terminal = async () => {
    const body = { projectId: on.projectId, kind: "terminal" };
    const { thread } = await on.api<{ thread: Thread }>("POST", "/v1/threads", body);
    await Bun.sleep(1000);
    return on.thread(thread.id, thread.tmuxPaneId as string);
  };

  test("[flags] every option used is there, every command goes past the terminal's wrapper", () => {
    const help = spawnSync(claude, ["--help"], { encoding: "utf8" }).stdout;
    for (const flag of [
      "--mcp-config",
      "--settings",
      "--resume",
      "--fork-session",
      "--session-id",
      "--name",
      "--dangerously-skip-permissions",
    ]) {
      expect(help).toContain(flag);
    }
    const commands = [...help.slice(help.indexOf("\nCommands:")).matchAll(/^ {2}([a-z][\w|-]*)/gm)];
    expect(commands.length).toBeGreaterThan(5);
    expect(commands.flatMap((m) => (m[1] as string).split("|")).filter((c) => !PASSTHROUGH.includes(c))).toEqual([]);
  });

  test.concurrent("[transcript] a long reply is in the chat word for word, and the meters are filled", async () => {
    const t = await on.open();
    await t.turn("do:slow");
    await until(async () => (await messages(t.id)).some((m) => m.kind === "assistant_text"), "the reply");
    const said = (await messages(t.id)).flatMap((m) => (m.kind === "assistant_text" ? [m.text] : [])).join("");
    const n = /^Reply (\d+), line 0\./.exec(said)?.[1];
    expect(said.trim().split("\n")).toEqual(Array.from({ length: 12 }, (_, i) => `Reply ${n}, line ${i}.`));
    expect(on.phone.statusline(t.id)).toMatchObject({
      modelId: expect.any(String),
      effort: expect.any(String),
      costUsd: expect.any(Number),
      contextTokens: expect.any(Number),
    });
  });

  test.concurrent("[failure] a turn that an API error or a limit ended is told as failed, with its words", async () => {
    const t = await on.open();
    const unread = async () => (await t.now()).unread;
    for (const [what, words] of [
      ["do:fail", "The test says no."],
      ["do:limit", "You have hit your limit."],
    ] as const) {
      await t.turn(what);
      await until(async () => (await unread())?.failed, `${what} is told as failed`);
      expect((await unread())?.text).toContain(words);
      await until(
        async () => (await messages(t.id)).some((m) => JSON.stringify(m).includes(words)),
        `${what} is in the chat`,
      );
    }
    await t.turn("do:slow");
    await until(async () => (await unread())?.text?.startsWith("Reply"), "the next reply");
    expect((await unread())?.failed).toBeFalsy();
  });

  test.concurrent("[agents] a background agent is listed, runs and is done", async () => {
    const t = await on.open();
    await t.send("do:agent");
    await until(async () => (await agentsOf(t.id)).some((a) => a.status === "running"), "the agent runs");
    const [agent] = await agentsOf(t.id);
    expect(agent).toMatchObject({ kind: "subagent", label: "Look around" });
    await until(async () => (await agentsOf(t.id))[0]?.status === "done", "the agent is done");
    expect(await agentsOf(t.id)).toHaveLength(1);
    await t.is("idle");
    // Its report comes back as a prompt of Claude Code's own, which nobody typed.
    expect(await t.said()).toEqual(["do:agent"]);
  });

  test.concurrent("[shells] a background command is listed, runs and fails with its exit code", async () => {
    const t = await on.open();
    await t.send("do:shell");
    const seen = new Set<string>();
    await until(async () => {
      const [shell] = await agentsOf(t.id);
      if (shell) seen.add(shell.status);
      return shell?.status === "failed";
    }, "the command failed").catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await agentsOf(t.id))}\n${t.screen()}`);
    });
    expect(seen).toContain("running");
    expect(await agentsOf(t.id)).toMatchObject([{ kind: "shell", label: "Wait and fail", exitCode: 3 }]);
    await t.is("idle");
    expect(await t.said()).toEqual(["do:shell"]);
  });

  test.concurrent("[mcp] Claude has Undercut's tools and names its thread", async () => {
    const t = await on.open();
    await t.send("do:rename");
    await until(
      async () => (await t.now()).title === "Named by Claude" || (await t.now()).status === "needs_input",
      "the name",
    );
    if ((await t.now()).status === "needs_input") {
      const p = (await state()).permissions.find((p) => p.threadId === t.id) as PermissionRequest;
      expect(p.toolName).toBe("mcp__ccx__rename_thread");
      const { threadId, inputDigest } = p;
      await on.api("POST", `/v1/permissions/${p.id}`, { threadId, inputDigest, decision: "allow" });
    }
    await until(async () => (await t.now()).title === "Named by Claude", "the name").catch((err) => {
      throw new Error(`${err.message}\n${[...on.model.offered].filter((o) => o.startsWith("mcp"))}\n${t.screen()}`);
    });
  });

  test.concurrent("[permission] allowed from the phone the command runs; a refusal and its reason reach Claude", async () => {
    const t = await on.open();
    const ask = async (body: object) => {
      await t.send("do:ask");
      await t.is("needs_input");
      let p: PermissionRequest | undefined;
      await until(async () => {
        p = (await state()).permissions.find((p) => p.threadId === t.id && p.status === "pending");
        return p;
      }, "the request");
      const { id, threadId, inputDigest, toolName } = p as PermissionRequest;
      expect(toolName).toBe("Bash");
      expect((await on.api("POST", `/v1/permissions/${id}`, { threadId, inputDigest, ...body })).httpStatus).toBe(200);
      await t.is("idle");
      await until(() => !t.screen().includes("Do you want to proceed?"), "the dialog closes");
    };
    await ask({ decision: "allow" });
    await ask({ decision: "deny", message: "not on a Friday" });
    await on.read("not on a Friday");
  });

  test.concurrent('[terminal] `claude "…"` typed in a terminal: Claude gets the prompt, the thread its status', async () => {
    const t = await terminal();
    t.type('claude "do:slow typed by hand"');
    t.key("Enter");
    await t.is("working").catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    await on.read("typed by hand");
    expect((await t.now()).claudeRunning).toBe(true);
    await t.is("idle");
    expect((await t.send("and from the phone")).httpStatus).toBe(200);
    await on.read("and from the phone");
  });

  test.concurrent("[fork] a fork has the talk so far and knows its parent; /clear starts afresh", async () => {
    const t = await on.open();
    await t.turn("do:slow before the fork");
    const from = (await t.now()).activeSessionId;
    const made = await on.api<{ thread: Thread }>("POST", `/v1/threads/${t.id}/fork`, { prompt: "after the fork" });
    expect(made.httpStatus).toBeLessThan(300);
    const fork = on.thread(made.thread.id, made.thread.tmuxPaneId as string);
    await on.read("after the fork");
    await until(async () => (await fork.said()).includes("after the fork"), "the fork's own prompt");
    expect(await fork.said()).toEqual(["do:slow before the fork", "after the fork"]);
    const parent = async () => (await state()).sessions.find((s) => s.threadId === fork.id)?.parentSessionId;
    await until(async () => (await parent()) === from, "the fork's parent");

    expect((await t.send("/clear", { asCommand: true })).httpStatus).toBe(200);
    await until(async () => (await t.now()).activeSessionId !== from, "a new session");
    await t.is("idle");
    await t.turn("after the clear");
    expect(await t.said()).toContain("after the clear");
  });

  test.concurrent("[compact] /compact keeps the older talk in the chat", async () => {
    const t = await on.open();
    await t.turn("do:slow the first thing");
    await t.turn("do:slow the second thing");
    expect((await t.send("/compact", { asCommand: true })).httpStatus).toBe(200);
    await until(() => /Compacted|Conversation compacted/i.test(t.screen()), "compacted").catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    await t.is("idle");
    await t.turn("the third thing");
    const said = (await t.said()).filter((m) => !m.startsWith("/"));
    expect(said).toEqual(["do:slow the first thing", "do:slow the second thing", "the third thing"]);
  });

  test.concurrent("[trust] a new folder: the thread waits for you, and the answer from an app starts Claude", async () => {
    const repoPath = join(on.repo, "../new-folder");
    mkdirSync(repoPath);
    const project = await on.api<{ project: Project }>("POST", "/v1/projects", { repoPath });
    const { thread } = await on.api<{ thread: Thread }>("POST", "/v1/threads", { projectId: project.project.id });
    const t = on.thread(thread.id, thread.tmuxPaneId as string);
    await until(async () => (await t.now()).awaitingTrust, "waiting for trust").catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    expect((await on.api("POST", `/v1/threads/${t.id}/trust`)).httpStatus).toBe(200);
    await t.ready();
    await until(async () => !(await t.now()).awaitingTrust, "trusted");
  });
});
