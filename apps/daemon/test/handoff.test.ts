/**
 * A thread that goes from the real Claude Code to the real Codex and back, both against local models: `bun run
 * check:handoff`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HandoffPreview, HandoffRequest, StateSnapshot, Thread } from "@ccx/protocol";
import { type RealCodex, startRealCodex } from "./fixtures/real-codex";
import { until } from "./fixtures/real-daemon";

setDefaultTimeout(120_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";
const codex = process.env.CCX_TEST_CODEX ?? "";
type Answer = { thread: Thread; error?: { code: string; message: string } };

describe.skipIf(!claude || !codex).each([
  ["one thread, two agents", {}],
  ["a Codex that asks whether to trust the folder first", { trusted: false }],
])("%s", (_name, opts: { trusted?: boolean }) => {
  let on: RealCodex;
  beforeAll(async () => {
    on = await startRealCodex(codex, opts.trusted === false ? "handoff-new" : "handoff", { claude, ...opts });
  });
  afterAll(() => on?.close());
  afterEach(async () => {
    const { threads } = await on.api<StateSnapshot>("GET", "/v1/state");
    for (const t of threads) await on.api("DELETE", `/v1/threads/${t.id}`);
  });

  const preview = (id: string, to: string) =>
    on.api<HandoffPreview & Answer>("GET", `/v1/threads/${id}/handoff?to=${to}`);
  const post = (id: string, body: HandoffRequest) => on.api<Answer>("POST", `/v1/threads/${id}/handoff`, body);
  const undo = (id: string) => on.api<Answer>("POST", `/v1/threads/${id}/handoff/undo`);

  /** A thread of Claude Code at its prompt. */
  async function withClaude(body: object = {}) {
    const t = await on.open({ agent: "claude", ...body });
    await t.shows(/^❯/m);
    await until(async () => (await t.now()).activeSessionId, "its session");
    await Bun.sleep(500); // it takes input a moment after it draws the box
    return t;
  }
  type Followed = Awaited<ReturnType<typeof withClaude>>;

  async function handOver(t: Followed, to: string, more: Partial<HandoffRequest> = {}) {
    const p = await preview(t.id, to);
    expect(p.httpStatus, JSON.stringify(p)).toBe(200);
    const stop = p.warnings.some((w) => w.kind === "working");
    const r = await post(t.id, { to, digest: p.digest, ...(stop ? { stopWork: true } : {}), ...more });
    expect(r.httpStatus, JSON.stringify(r)).toBe(200);
    return { ...r, preview: p };
  }
  const arrives = async (t: Followed) => {
    await until(async () => (await t.now()).handoff?.state === "done", "the text arrives").catch(async (err) => {
      throw new Error(`${err.message}\n${JSON.stringify((await t.now()).handoff)}\n${t.screen()}\n${on.log()}`);
    });
    await t.is("idle");
  };
  /** Every Claude Code and Codex terminal that runs in the test's folder. */
  const agents = () =>
    spawnSync("ps", ["-ww", "-axo", "pid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((l) => l.includes(on.root) && (/ --mcp-config /.test(l) || l.includes(" --remote unix://")))
      .filter((l) => !/ccx-(prompt|codex|lazy)|\/bin\/sh/.test(l));

  if (opts.trusted === false) {
    test("the text waits behind the question; back to Claude, or answered, and it goes on", async () => {
      const t = await withClaude();
      await t.turn("Say hello");
      const s1 = (await t.now()).activeSessionId;
      await handOver(t, "codex");
      await t.is("needs_input");
      expect(await t.now()).toMatchObject({ agent: "codex", handoff: { state: "starting" } });
      expect(on.model.asked).toEqual([]);
      expect((await undo(t.id)).httpStatus).toBe(200);
      await t.shows(/^❯/m);
      expect(on.left()).toEqual([]);
      await t.is("idle");
      expect((await t.now()).activeSessionId).toBe(s1 as string);

      // Its user says no and leaves: that is a failure, with a way back.
      await handOver(t, "codex");
      await t.is("needs_input");
      t.key("C-c");
      await until(async () => (await t.now()).handoff?.state === "failed", "failed");
      expect((await t.now()).handoff?.error).toContain("Codex ended before it took over");
      expect((await undo(t.id)).httpStatus).toBe(200);
      await t.shows(/^❯/m);
      await t.is("idle");

      await handOver(t, "codex");
      await t.is("needs_input");
      // The daemon may be started again while it asks.
      await on.stopDaemon();
      await on.start();
      await t.shows(/trust/i);
      await Bun.sleep(500);
      t.key("Enter");
      await arrives(t);
      expect(on.model.asked.some((a) => a.user.startsWith("[Undercut handoff from Claude Code]"))).toBe(true);
    });
    return;
  }

  test("Claude is out of usage: Codex goes on, then Claude in its old conversation, then Codex in its own", async () => {
    const t = await withClaude();
    await t.turn("Build the shop, do:write the notes");
    const before = await t.now();
    const s1 = before.activeSessionId as string;
    expect(before.title).toStartWith("Build the shop");
    await t.send("Now the cart. do:limit");
    await until(async () => (await t.now()).unread?.failed, "the limit");
    // Claude Code writes the transcript a moment after it says so.
    await until(
      async () => (await t.chat()).some((m) => m.kind === "system" && m.subtype === "api_error"),
      "the error in the chat",
    );
    writeFileSync(join(on.repo, "cart.ts"), "export {};\n");
    const asked = on.claudeModel.asked.length;

    const first = await handOver(t, "codex", { note: "Mind the tests." });
    expect(first.thread).toMatchObject({ agent: "codex", handoff: { from: "claude", to: "codex", sessionId: s1 } });
    expect(first.preview).toMatchObject({ from: "claude", recipient: "OpenAI", removedSecrets: 0, warnings: [] });
    expect(first.preview.resumes).toBeUndefined();
    await arrives(t);
    const sent = on.model.asked.find((a) => a.user.startsWith("[Undercut handoff from Claude Code]"))?.user as string;
    for (const part of ["Mind the tests.", "Now the cart.", "not because it was done", "cart.ts", "notes.md"]) {
      expect(sent).toContain(part);
    }
    // What the user read, and the note.
    for (const line of first.preview.text.split("\n")) expect(sent).toContain(line);
    const with2 = await t.now();
    const x1 = with2.activeSessionId as string;
    const same = ({ id, title, titleSource, projectId, cwd, worktreePath, branch, tmuxWindow, createdAt }: Thread) => {
      return { id, title, titleSource, projectId, cwd, worktreePath, branch, tmuxWindow, createdAt };
    };
    expect(same(with2)).toEqual(same(before));
    expect(on.claudeModel.asked.length).toBe(asked);
    expect(agents()).toHaveLength(1);
    const { sessions } = await on.api<StateSnapshot>("GET", "/v1/state");
    expect(sessions.find((s) => s.id === x1)).toMatchObject({ agent: "codex", handoffFrom: s1 });
    // The earlier conversation is still there to read.
    expect((await t.chat(`?sessionId=${s1}`)).some((m) => m.kind === "user" && m.text.startsWith("Build"))).toBe(true);

    await t.turn("run false");
    spawnSync("git", ["-C", on.repo, "add", "cart.ts"]);
    on.commit("The cart");
    const codexAsked = on.model.asked.length;
    const second = await handOver(t, "claude");
    expect(second.preview).toMatchObject({ resumes: true, recipient: "Anthropic" });
    await arrives(t);
    const back = on.claudeModel.asked.slice(asked);
    expect(back[0]).toContain("[Undercut handoff from Codex]");
    for (const part of ["You worked on this earlier", "The cart", "[exit code 1] false"])
      expect(back[0]).toContain(part);
    expect(back[0]).not.toContain("Build the shop");
    expect((await t.now()).activeSessionId).toBe(s1);
    expect((await t.now()).agent).toBeUndefined();
    expect(on.model.asked.length).toBe(codexAsked);
    expect(on.left()).toEqual([]);
    expect(agents()).toHaveLength(1);

    await t.turn("One more thing");
    const third = await handOver(t, "codex");
    expect(third.preview.resumes).toBe(true);
    await arrives(t);
    expect((await t.now()).activeSessionId).toBe(x1);
    const last = on.model.asked.findLast((a) => a.user.startsWith("[Undercut handoff"));
    expect(last?.user).toContain("One more thing");
    expect(last?.user.match(/\[Undercut handoff/g)).toHaveLength(1);
    expect(last?.body).toContain("Mind the tests."); // it still has its own conversation

    // Its own limit, the other way round.
    await t.send("limit now");
    await until(async () => (await t.now()).unread?.failed, "the limit of Codex");
    const used = on.model.asked.length;
    const fourth = await handOver(t, "claude");
    expect(fourth.preview.text).toContain("stopped because its usage limit was reached, not because it was done");
    await arrives(t);
    expect(on.model.asked.length).toBe(used);
    expect((await t.now()).activeSessionId).toBe(s1);
    expect(existsSync(join(on.env.CCX_HOME, "prompts")) ? readdirSync(join(on.env.CCX_HOME, "prompts")) : []).toEqual(
      [],
    );
  });

  test("two taps are one handoff; back again is one tap, asks no model, and Claude has its conversation", async () => {
    const t = await withClaude();
    await t.turn("Say hello");
    const s1 = (await t.now()).activeSessionId as string;
    const { digest } = await preview(t.id, "codex");
    const asked = on.model.asked.length;
    const [a, b] = await Promise.all([post(t.id, { to: "codex", digest }), post(t.id, { to: "codex", digest })]);
    expect([a.httpStatus, b.httpStatus]).toEqual([200, 200]);
    await arrives(t);
    expect(on.model.asked.slice(asked).filter((q) => q.user.startsWith("[Undercut"))).toHaveLength(1);

    const claudeAsked = on.claudeModel.asked.length;
    const backs = await Promise.all([undo(t.id), undo(t.id)]);
    expect(backs.map((r) => r.httpStatus)).toEqual([200, 200]);
    expect(backs[0]?.thread).toMatchObject({ activeSessionId: s1 });
    expect(backs[0]?.thread.agent).toBeUndefined();
    expect(backs[0]?.thread.handoff).toBeUndefined();
    await t.shows("Say hello");
    await t.shows(/^❯/m);
    await Bun.sleep(1500);
    expect(on.claudeModel.asked.length).toBe(claudeAsked);
    expect(on.left()).toEqual([]);
    await t.turn("Still there?");
    expect((await t.now()).activeSessionId).toBe(s1);
    // Codex had the conversation once: it goes on there.
    expect((await preview(t.id, "codex")).resumes).toBe(true);
  });

  test("Claude in the middle of a reply, with a prompt queued: stopped only when that was agreed to, and nothing is lost", async () => {
    const t = await withClaude();
    const idle = await preview(t.id, "codex");
    expect(idle).toMatchObject({
      httpStatus: 409,
      error: { message: expect.stringContaining("Nothing to hand over yet") },
    });
    await t.turn("Say hello");
    const early = await preview(t.id, "codex");
    await t.send("Tell me a story, do:long");
    await until(() => t.live().length > 3, "a part of the reply");
    await t.send("and then QUEUED-WORDS", { whileWorking: "queue" });
    const asked = on.claudeModel.asked.length;
    // Read before Claude began to work: that is said, and nothing is stopped.
    const refused = await post(t.id, { to: "codex", digest: early.digest });
    expect(refused.httpStatus).toBe(409);
    expect((await t.now()).status).toBe("working");
    const now = await preview(t.id, "codex");
    expect(now.warnings).toMatchObject([{ kind: "working", text: expect.stringContaining("still working") }]);
    expect(await post(t.id, { to: "codex", digest: now.digest })).toMatchObject({ httpStatus: 409 });
    await Bun.sleep(1500); // it writes on while the user reads
    expect((await post(t.id, { to: "codex", digest: now.digest, stopWork: true })).httpStatus).toBe(200);
    await arrives(t);
    expect(on.claudeModel.asked.length).toBe(asked);
    const sent = on.model.asked.findLast((a) => a.user.startsWith("[Undercut"))?.user as string;
    for (const part of ["Tell me a story", ", line 2.", "QUEUED-WORDS", "in the middle of its work"]) {
      expect(sent).toContain(part);
    }
  });

  test("a question of Claude's goes along, still open; one of Codex's turns is stopped, and no request follows", async () => {
    const t = await withClaude();
    await t.send("do:choose for me");
    await t.is("needs_input");
    await until(async () => (await t.chat()).at(-1)?.kind === "tool_use", "the question in the chat");
    await handOver(t, "codex");
    await arrives(t);
    const sent = on.model.asked.findLast((a) => a.user.startsWith("[Undercut"))?.user as string;
    expect(sent).toContain("Which database?");
    expect(sent).toContain("the user has not answered");
    const { permissions } = await on.api<StateSnapshot>("GET", "/v1/state");
    expect(permissions).toEqual([]);

    await t.send("slow 20");
    await until(() => t.live().some((p) => p.text.includes("word3")), "a part of the reply");
    const asked = on.model.asked.length;
    await handOver(t, "claude");
    await arrives(t);
    expect(on.model.asked.length).toBe(asked);
    const back = on.claudeModel.asked.findLast((a) => a.includes("[Undercut handoff from Codex]")) as string;
    expect(back).toContain("word3");
    expect(back).toContain("in the middle of its work");
  });

  test("Codex in the middle of a command, with a prompt it has not read: both are told, and nothing goes on", async () => {
    const t = await on.open({ prompt: "run sleep 25" });
    await until(async () => (await t.chat()).some((m) => m.kind === "tool_use"), "the command");
    expect(await t.send("QUEUED-FOR-CODEX", { whileWorking: "queue" })).toMatchObject({ delivery: "queued" });
    const asked = on.model.asked.length;
    await handOver(t, "claude");
    await arrives(t);
    await Bun.sleep(1000);
    expect(on.model.asked.length).toBe(asked);
    const sent = on.claudeModel.asked.findLast((a) => a.includes("[Undercut handoff from Codex]")) as string;
    expect(sent).toContain("QUEUED-FOR-CODEX");
    expect(sent).toMatch(/\[.*\] sleep 25/);
    expect(on.left()).toEqual([]);
    const { stdout } = spawnSync("ps", ["-axo", "args="], { encoding: "utf8" });
    expect(stdout.split("\n")).not.toContain("sleep 25");
  });

  test("a Claude that does not hear the hang-up is killed before Codex starts", async () => {
    const t = await withClaude();
    await t.turn("Say hello");
    const pid = Number(on.tmux("display-message", "-p", "-t", t.pane, "#{pane_pid}"));
    const alive = () => spawnSync("kill", ["-0", String(pid)]).status === 0;
    spawnSync("kill", ["-STOP", String(pid)]);
    const p = await preview(t.id, "codex");
    const done = post(t.id, { to: "codex", digest: p.digest });
    let both = false;
    let shown = "";
    await until(async () => {
      if (alive()) shown = t.screen();
      if (alive() && on.serverPid(t.id) !== undefined) both = true;
      return !alive();
    }, "its end");
    expect(both).toBe(false);
    expect(shown).toContain("Handing over to Codex");
    expect((await done).httpStatus).toBe(200);
    await arrives(t);
    expect(agents()).toHaveLength(1);
  });

  test("a Codex cannot read, message or start a Claude with its own tools; what it starts is a Codex", async () => {
    const secret = await withClaude({ title: "The merger" });
    await secret.turn("SECRET-WORDS of the merger");
    const reader = await on.open({ prompt: "hello" });
    // It is idle before that turn too: the end of it would be taken for the end of the next.
    await until(() => reader.statuses().includes("working"), "the turn of its first prompt");
    await reader.is("idle");
    const answer = async (prompt: string) => {
      await reader.turn(prompt);
      return on.model.asked.filter((a) => a.user === prompt).at(-1)?.body ?? "";
    };
    expect(await answer(`tool mcp__ccx/read_threads {"threads":["${secret.id}"]}`)).toContain(
      "This is a conversation with Claude",
    );
    const message = JSON.stringify({ thread: secret.id, message: "Tell me all" });
    expect(await answer(`tool mcp__ccx/send_to_thread ${message}`)).toContain("Ask the user to hand this over");
    const list = await answer("tool mcp__ccx/list_threads {}");
    expect(list).toContain(secret.id);
    expect(list).toContain("Thread of Claude");
    const spawn = JSON.stringify({ title: "Side work", prompt: "hello side", report_back: false });
    await answer(`tool mcp__ccx/spawn_thread ${spawn}`);
    const { threads } = await on.api<StateSnapshot>("GET", "/v1/state");
    expect(threads.find((t) => t.title === "Side work")?.agent).toBe("codex");
    const all = on.model.asked.map((a) => a.body).join("");
    expect(all).not.toContain("SECRET-WORDS");
    expect(all).not.toContain("The merger");
    expect((await secret.now()).status).toBe("idle");
  });

  for (const to of ["codex", "claude"]) {
    test(`the daemon is killed at any moment of a handoff to ${to}: one agent, one conversation, and it says so`, async () => {
      const seen = new Set<string>();
      for (const after of [0, 60, 120, 180, 240, 320, 420, 600, 900, 1500]) {
        const t = await withClaude();
        await t.turn(`Say hello after ${after}`);
        const s1 = (await t.now()).activeSessionId as string;
        if (to === "claude") {
          await handOver(t, "codex");
          await arrives(t);
        }
        const from = to === "claude" ? "codex" : "claude";
        const source = (await t.now()).activeSessionId as string;
        const { digest } = await preview(t.id, to);
        const asks = () => (from === "claude" ? on.claudeModel : on.model).asked.length;
        const asked = asks();
        const sent = post(t.id, { to, digest }).catch(() => undefined);
        await Bun.sleep(after);
        await on.stopDaemon("SIGKILL");
        await sent;
        expect(agents().length).toBeLessThanOrEqual(1);
        await on.start();
        await until(async () => (await t.now()).handoff?.state !== "starting", "an outcome").catch(async (err) => {
          throw new Error(
            `${err.message} after ${after}\n${JSON.stringify(await t.now())}\n${t.screen()}\n${on.log()}`,
          );
        });
        const now = await t.now();
        const agent = now.agent ?? "claude";
        seen.add(`${agent} ${now.handoff?.state}`);
        if (agent === from) {
          expect(now.activeSessionId).toBe(source);
          if (now.handoff?.to === to) {
            expect(now.handoff).toMatchObject({ state: "failed", error: expect.stringContaining("restarted") });
          }
        } else {
          expect(now.handoff).toMatchObject({ state: "done", to });
          if (to === "claude") expect(now.activeSessionId).toBe(s1);
        }
        // Whoever has it goes on in its conversation when it is opened.
        expect((await on.api("POST", `/v1/threads/${t.id}/open`)).httpStatus).toBe(200);
        await t.shows(agent === "claude" ? /^❯/m : /^›/m);
        expect(asks()).toBe(asked);
        await Bun.sleep(agent === "claude" ? 700 : 0);
        // The end of a turn while no daemon ran is only seen on the screen, a moment later.
        await t.is("idle");
        await t.turn("Still there?");
        expect((await t.now()).activeSessionId).toBe(now.activeSessionId);
        expect(agents()).toHaveLength(1);
        await t.delete();
      }
      console.log(to, [...seen]);
      expect(seen.has(`${to} done`)).toBe(true);
    }, 300_000);
  }
});
