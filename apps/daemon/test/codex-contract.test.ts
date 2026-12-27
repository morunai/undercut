/**
 * What Undercut relies on in Codex: the real Codex against the local model, nothing leaves the machine and no account is
 * used.
 *
 *   bun run check:codex
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ListAgentsResponse } from "@ccx/protocol";
import { defaultExec, TESTED_CODEX_VERSION } from "../src/install/doctor";
import { checkCodex } from "../src/install/prereqs";
import { tempDir } from "../src/testing";
import { type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(60_000);
const codex = process.env.CCX_TEST_CODEX ?? "";

const alive = (pid: number | undefined) => pid !== undefined && spawnSync("kill", ["-0", String(pid)]).status === 0;

describe.skipIf(!codex)("what Undercut relies on in Codex", () => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, "codex");
  });
  afterAll(async () => {
    await on?.close();
    expect(on?.left() ?? []).toEqual([]);
  });

  test("[ready] its version, and whether it wants an account, without reading its files", async () => {
    // A model provider that needs no account: ready although nobody is signed in.
    const { agents } = await on.api<ListAgentsResponse>("GET", "/v1/agents");
    const found = agents.find((a) => a.id === "codex");
    expect(found).toMatchObject({ ready: true });
    if (found?.version !== TESTED_CODEX_VERSION)
      console.warn(`Codex ${found?.version}, tested ${TESTED_CODEX_VERSION}`);
    // The default provider wants one.
    const home = tempDir("codex-signed-out-");
    const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, ".codex") };
    mkdirSync(env.CODEX_HOME);
    const check = await checkCodex({ path: "", codexBin: codex, env, exec: defaultExec });
    expect(check).toMatchObject({ ready: false, reason: expect.stringContaining("not signed in") });
  });

  test.concurrent("[launch] a prompt given with the thread runs, in the thread's folder", async () => {
    const t = await on.open({ prompt: "run pwd" });
    await until(
      () => on.model.asked.some((a) => a.user === "run pwd" && a.body.includes("_output")),
      "the command ran",
    );
    const answer = on.model.asked.findLast((a) => a.user === "run pwd")?.body ?? "";
    expect(answer.slice(answer.indexOf("_output"))).toContain(on.repo);
    expect((await t.now()).agent).toBe("codex");
    await t.delete();
  });

  test.concurrent("[tools] ccx's own tools run unasked and know their thread", async () => {
    // Codex shows the model an MCP server's tools only when it searches for them; they can be called all the same.
    const t = await on.open({ prompt: `tool mcp__ccx/rename_thread {"title":"Named by Codex"}` });
    await until(async () => (await t.now()).title === "Named by Codex", "the name").catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    await t.delete();
  });

  test.concurrent("[prompt] a long one arrives whole, and none is taken for a command or an option", async () => {
    const long = `Đọc hết: ${"Tiếng Việt có dấu, \"quotes\" 'and' $(touch /nope) `id`\n".repeat(900)}the end`;
    const prompts = [long, "--help me", "/status is a word here"];
    const made = await Promise.all(prompts.map((prompt) => on.open({ prompt })));
    for (const prompt of prompts) {
      await until(() => on.model.asked.some((a) => a.user.trim() === prompt.trim()), prompt.slice(0, 20));
    }
    for (const t of made) await t.delete();
  });

  test.concurrent("[end] idle: the window's end is the server's; deleted, nothing is left", async () => {
    const t = await on.open({ prompt: "hello there" });
    await t.shows("Echo");
    const pid = on.serverPid(t.id);
    expect(alive(pid)).toBe(true);
    const from = Date.now();
    await t.delete();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - from).toBeLessThan(3000);
    expect(on.left().filter((line) => line.includes(t.id))).toEqual([]);
  });

  test.concurrent("[end] in the middle of a turn: gone within three seconds, its command too, and free to open", async () => {
    const command = "sleep 41.7";
    const t = await on.open({ prompt: `run ${command}` });
    // The command itself, not the terminal that has it in its prompt.
    const sleeping = () => spawnSync("pgrep", ["-fx", command], { encoding: "utf8" }).stdout.trim();
    await until(() => sleeping() !== "", "the command runs");
    const pid = on.serverPid(t.id);
    const from = Date.now();
    await t.delete();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - from).toBeLessThan(3500);
    expect(on.left().filter((line) => line.includes(t.id))).toEqual([]);
    await until(() => sleeping() === "", "the command ended", 2000);
    // Only one Codex may write a conversation: the user's own can now.
    const id = on.conversation(command) as string;
    const pane = on
      .tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-c", on.repo, codex, "--no-daemon", "resume", id)
      .trim();
    const screen = () => on.tmux("capture-pane", "-p", "-t", pane);
    await until(() => screen().includes(`run ${command}`), "the conversation elsewhere").catch((err) => {
      throw new Error(`${err.message}\n${screen()}`);
    });
    expect(screen()).not.toContain("open in another app");
    on.tmux("kill-pane", "-t", pane);
  });

  test.concurrent("[end] quit in its terminal: the server goes with it", async () => {
    const t = await on.open({ prompt: "before quitting" });
    await t.shows("Echo");
    const pid = on.serverPid(t.id);
    t.type("/quit");
    await Bun.sleep(400);
    t.key("Enter");
    await until(() => !alive(pid), "the server ended", 6000).catch((err) => {
      throw new Error(`${err.message}\n${t.screen()}`);
    });
    await until(async () => (await t.now()).status === "exited", "exited");
    await t.delete();
  });
});

describe.skipIf(!codex)("a Codex that is new to the folder", () => {
  test("bug 26: the first prompt waits behind the folder question and runs once a person has answered", async () => {
    const on = await startRealCodex(codex, "codex-new", { trusted: false });
    try {
      const t = await on.open({ prompt: "after the question" });
      await t.shows(/trust/i);
      expect(on.model.asked).toEqual([]);
      await Bun.sleep(500); // it takes input a moment after it draws the question
      t.key("Enter");
      await on.read("after the question");
    } finally {
      await on.close();
    }
  });

  test("the daemon alone restarts: Codex and its turn go on, and are not taken for left over", async () => {
    const on = await startRealCodex(codex, "codex-restart");
    try {
      const t = await on.open({ prompt: "slow 6" });
      await t.shows("word3 ");
      const pid = on.serverPid(t.id);
      await on.stopDaemon();
      await on.start();
      await Bun.sleep(1000);
      expect(alive(pid)).toBe(true);
      await t.shows("word23");
      await t.delete();
      expect(on.left()).toEqual([]);
    } finally {
      await on.close();
    }
  });
});
