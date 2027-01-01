/**
 * What a Mac and an iPhone see while the real Claude Code works (opt-in, see claude-turns.test.ts):
 *
 *   CCX_TEST_CLAUDE="$(which claude)" bun test apps/daemon/test/claude-stories.test.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type {
  ClaudeModel,
  ListModelsResponse,
  SetModelRequest,
  SetModelResponse,
  StateSnapshot,
  ThreadChangesResponse,
} from "@ccx/protocol";
import { tempDir } from "../src/testing";
import { type RealClaude, startRealClaude, until } from "./fixtures/real-claude";

setDefaultTimeout(90_000);
const claude = process.env.CCX_TEST_CLAUDE ?? "";
const ROOT = join(import.meta.dir, "../../..");
/** How long each step took, for the record. */
const took = (what: string, ms: number) => console.log(`  ${what}: ${ms} ms`);

describe.skipIf(!claude)("a Mac and an iPhone, one daemon", () => {
  let on: RealClaude;
  beforeAll(async () => {
    on = await startRealClaude(claude, "stories");
  });
  afterAll(() => on?.close());

  test.concurrent("a reply streams to both; Esc in the terminal: both idle, no working line, nothing unread", async () => {
    const t = await on.open();
    const from = Date.now();
    expect((await t.send("do:long")).delivery).toBe("submitted");
    took("sent -> working on both", await t.is("working"));
    const streams = (c: RealClaude["mac"]) =>
      c.events.some((e) => e.type === "transcript.partial" && e.threadId === t.id && e.at >= from);
    await until(() => streams(on.mac) && streams(on.phone), "the reply streams to both");
    took("sent -> text on both", Date.now() - from);
    await Bun.sleep(1500);
    t.key("Escape");
    const idle = await t.is("idle", 2000);
    took("Esc -> idle on both", idle);
    took("... and no working line", idle + (await t.quiet(2000 - idle)));
    await Bun.sleep(1000);
    expect((await t.now()).unread).toBeUndefined();
  });

  test.concurrent("Stop from the phone while a tool runs", async () => {
    const t = await on.open();
    await t.send("do:nap");
    await t.is("working");
    await Bun.sleep(1500);
    const at = Date.now();
    expect((await t.stop()).httpStatus).toBe(200);
    await t.is("idle", 2000);
    await t.quiet();
    took("Stop -> idle on both", Date.now() - at);
    expect((await t.now()).unread).toBeUndefined();
    // The next prompt goes through at once.
    expect((await t.send("after the stop")).delivery).toBe("submitted");
    await t.is("working");
    await t.is("idle");
  });

  test.concurrent("two messages queued during a tool: each once in the transcript, in order", async () => {
    const t = await on.open();
    await t.send("do:nap");
    await t.is("working");
    await Bun.sleep(1000);
    for (const text of ["queued one", "queued two"]) {
      expect((await t.send(text, { whileWorking: "queue" })).delivery).toBe("queued");
    }
    await t.is("idle", 20_000);
    await Bun.sleep(500);
    expect((await t.said()).filter((m) => m.includes("queued"))).toEqual(["queued one", "queued two"]);
    expect(t.statuses(0).slice(-2)).toEqual(["working", "idle"]);
  });

  test.concurrent("one thread's Claude gives another work, and hears once when it stopped", async () => {
    const [lead, worker] = await Promise.all([on.open(), on.open()]);
    const send = (text: string) =>
      on.api("POST", `/v1/threads/${worker.id}/prompt`, { text, reportBack: true }, lead.id);
    const reports = async () => (await lead.said()).filter((m) => m.startsWith("Report from Undercut"));
    await worker.send("do:nap");
    await worker.is("working");
    await Bun.sleep(1000);
    expect(await send("do:slow the totals")).toMatchObject({ httpStatus: 200, delivery: "queued" });
    // Busy too when the report comes: it is held for 30 s after the request, or until that turn is over.
    await worker.is("idle", 30_000);
    await lead.send("do:nap");
    const at = Date.now();
    await until(async () => (await reports()).length === 1, "the report", 45_000);
    took("stopped -> report read", Date.now() - at);
    const got = (await worker.said()).find((m) => m.includes("the totals"));
    expect(got).toStartWith("Message from Claude in the thread");
    expect(got).toContain("not from the user");
    expect((await reports())[0]).toContain(worker.id);
    expect((await reports())[0]).toContain("Its last message:");
    await lead.is("idle", 30_000);
    await Bun.sleep(7000);
    expect(await reports()).toHaveLength(1);
  });

  test.concurrent("a report waits while the user types in the asking thread, and leaves the text alone", async () => {
    const [lead, worker] = await Promise.all([on.open(), on.open()]);
    const reports = async () => (await lead.said()).filter((m) => m.startsWith("Report from Undercut"));
    await lead.send("hello");
    await lead.is("idle");
    const from = Date.now();
    await on.api("POST", `/v1/threads/${worker.id}/prompt`, { text: "do:slow the totals", reportBack: true }, lead.id);
    for (const key of ["h", "a", "l", "f"]) lead.key(key);
    const held = () =>
      on.mac.events.some(
        (e) =>
          e.type === "thread.waits" &&
          e.threadId === lead.id &&
          e.at >= from &&
          JSON.stringify(e).includes('"held":true'),
      );
    await until(held, "the report is held", 60_000);
    await Bun.sleep(7000);
    expect(await reports()).toHaveLength(0);
    expect(lead.screen()).toMatch(/❯\shalf/);
    for (let i = 0; i < 4; i++) lead.key("BSpace");
    await until(async () => (await reports()).length === 1, "the report", 20_000);
  });

  test.concurrent("a message to a thread that asks for permission is refused; a report waits for its agents", async () => {
    const [lead, worker] = await Promise.all([on.open(), on.open()]);
    const send = (text: string) =>
      on.api("POST", `/v1/threads/${worker.id}/prompt`, { text, reportBack: true }, lead.id);
    const reports = async () => (await lead.said()).filter((m) => m.startsWith("Report from Undercut"));
    await worker.send("do:ask");
    await worker.is("needs_input");
    expect((await send("yes, go on")).httpStatus).toBe(409);
    worker.key("Escape");
    await worker.is("idle");
    const at = Date.now();
    expect((await send("do:agent")).httpStatus).toBe(200);
    await until(async () => (await reports()).length === 1, "the report", 60_000);
    // The turn that its result started was over.
    expect(worker.statuses(at).filter((s) => s === "idle").length).toBeGreaterThan(1);
  });

  test.concurrent("send now: the turn stops, Claude reads it and stays working", async () => {
    const t = await on.open();
    await t.send("do:long");
    await t.is("working");
    await Bun.sleep(1500);
    const at = Date.now();
    expect((await t.send("do:slow now", { whileWorking: "interrupt" })).delivery).toBe("submitted");
    await on.read("do:slow now");
    took("send now -> read", Date.now() - at);
    await t.is("idle");
    expect(t.statuses(at)).toEqual(["idle"]);
    expect((await t.said()).filter((m) => m.includes("now"))).toEqual(["do:slow now"]);
  });

  test.concurrent("text left in the terminal's box: a prompt from the phone goes past it, and it comes back", async () => {
    const t = await on.open();
    const box = () => /^❯\s+half a thought\s*$/m.test(t.screen());
    t.type("half a thought");
    await until(box, "the draft in the box");
    for (const extra of [{}, { whileWorking: "queue" }, { whileWorking: "interrupt" }] as const) {
      const text = `do:slow ${Object.values(extra)[0] ?? "idle"}`;
      const res = await t.send(text, extra);
      expect(res).toMatchObject({ httpStatus: 200 });
      await on.read(text);
      await t.is("working");
      if (Object.keys(extra).length === 0) await Bun.sleep(800);
      expect(t.screen()).toContain("half a thought");
    }
    await t.is("idle");
    const said = await t.said();
    expect(said.filter((m) => m.startsWith("do:slow"))).toEqual(["do:slow idle", "do:slow queue", "do:slow interrupt"]);
    expect(said.join("\n")).not.toContain("half a thought");
    expect(box()).toBe(true);
    // Stop keeps it too.
    await t.send("do:hang");
    await t.is("working");
    await Bun.sleep(700);
    await t.stop();
    await t.is("idle", 2000);
    await Bun.sleep(500);
    expect(box()).toBe(true);
  });

  test.concurrent("a slash command's panel left open: the next prompt closes it, wide and narrow; Login stays", async () => {
    await Promise.all(
      [100, 40].map(async (columns) => {
        const t = await on.open();
        on.tmux("resize-window", "-t", t.pane, "-x", String(columns), "-y", "30");
        await Bun.sleep(500);
        const opens = async (command: string) => {
          expect(await t.send(command, { asCommand: true })).toMatchObject({ httpStatus: 200 });
          await until(() => /^▔{20,}\s*$/m.test(t.screen()), `${command} is open`);
        };
        for (const command of ["/cost", "/model", "/status", "/help", "/config"]) {
          await opens(command);
          const at = Date.now();
          expect(await t.send(`after ${command.slice(1)}`)).toMatchObject({ httpStatus: 200, delivery: "submitted" });
          took(`${command} open -> prompt sent`, Date.now() - at);
          await on.read(`after ${command.slice(1)}`);
          await until(() => t.statuses(at).includes("working") && t.statuses(at).at(-1) === "idle", "its turn is over");
          await t.is("idle");
          await Bun.sleep(300);
        }
        // Stop closes it too, and in the middle of a turn the turn goes on until the prompt is read.
        await opens("/theme");
        expect((await t.stop()).httpStatus).toBe(200);
        expect(t.screen()).toMatch(/^❯\s*$/m);
        await t.send("do:sleep");
        await t.is("working");
        await Bun.sleep(1000);
        t.type("/status");
        await Bun.sleep(400);
        t.key("Enter");
        await until(() => t.screen().includes("▔▔▔"), "/status is open");
        expect((await t.send("after the tool", { whileWorking: "queue" })).delivery).toBe("queued");
        await t.is("idle");
        await opens("/login");
        const refused = await t.send("x");
        expect(refused).toMatchObject({ httpStatus: 409 });
        expect(JSON.stringify(refused)).toContain("Login");
        expect(t.screen()).toContain("Select login method");
        const said = (await t.said()).filter((m) => m.startsWith("after"));
        expect(said).toEqual(["cost", "model", "status", "help", "config", "the tool"].map((c) => `after ${c}`));
        expect((await t.said()).join("\n")).not.toContain("interrupted");
      }),
    );
  });

  test.concurrent("model and effort from the phone: this session only, no message, the draft stays", async () => {
    const { models } = await on.api<ListModelsResponse>("GET", "/v1/models");
    const byId = (id: string) => models.find((m) => m.id === id) as ClaudeModel;
    expect(models.length).toBeGreaterThan(2);
    const settings = () => readFileSync(join(on.repo, "../.claude/settings.json"), "utf8");
    const before = settings();
    // Wide, narrow, and too low for the whole list.
    await Promise.all(
      [
        [100, 30],
        [40, 30],
        [60, 14],
      ].map(async ([columns, rows]) => {
        const title = `Login ${columns}`; // Claude Code renames the second session of a name
        const t = await on.open({ title });
        on.tmux("resize-window", "-t", t.pane, "-x", String(columns), "-y", String(rows));
        await Bun.sleep(500);
        const choose = (body: SetModelRequest) => on.api<SetModelResponse>("POST", `/v1/threads/${t.id}/model`, body);
        const uses = async (model: string, effort: string) => {
          const modelId = byId(model).modelId;
          const ms = await until(() => {
            const s = on.phone.statusline(t.id);
            return s?.modelId === modelId && s?.effort === effort;
          }, `${model} ${effort}`).catch((err) => {
            throw new Error(`${err.message}\n${JSON.stringify(on.phone.statusline(t.id)?.raw)}\n${t.screen()}`);
          });
          took(`${model} ${effort} -> shown`, ms);
        };
        const at = Date.now();
        expect(await choose({ model: "sonnet", effort: "high" })).toEqual({ httpStatus: 200, applied: true });
        took("model and effort chosen", Date.now() - at);
        await uses("sonnet", "high");
        t.type("half a thought");
        await Bun.sleep(400);
        expect(await choose({ effort: "low" })).toMatchObject({ applied: true });
        await uses("sonnet", "low");
        await until(() => /^❯\s+half a thought\s*$/m.test(t.screen()), "the draft is back");
        t.key("C-u");
        await Bun.sleep(300);

        await t.turn("hello");
        await Bun.sleep(500);
        // Now the conversation is cached for the model in use, and Claude Code asks.
        const asked = await choose({ model: "haiku" });
        expect(asked).toMatchObject({ httpStatus: 200, applied: false });
        expect(asked.confirm).toMatch(/^Your next response will be slower and use more tokens.*re-read\.$/);
        await t.send("do:sleep");
        await t.is("working");
        await Bun.sleep(800);
        expect(await choose({ model: "haiku", effort: "max", confirm: true })).toMatchObject({ applied: true });
        await uses("haiku", "max");
        await t.is("idle");

        // Right as the turn ends: Claude Code still runs its Stop hooks.
        expect(await t.send("do:ask")).toMatchObject({ httpStatus: 200 });
        await t.is("needs_input");
        const asks = () => t.screen().includes("Do you want to proceed?");
        await until(asks, "the dialog");
        expect(await choose({ effort: "low" })).toMatchObject({ httpStatus: 409 });
        expect(asks()).toBe(true);
        expect(await choose({ model: "gpt" })).toMatchObject({ httpStatus: 400 });
        expect(await choose({})).toMatchObject({ httpStatus: 400 });
        t.key("Escape");
        await t.is("idle");
        expect((await t.said()).filter((m) => !m.startsWith("["))).toEqual(["hello", "do:sleep", "do:ask"]);
        expect((await t.now()).title).toBe(title);
      }),
    );
    expect(settings()).toBe(before);
  });

  test.concurrent("unread after a turn, read on the phone, seen by the Mac; a failed turn is idle and unread too", async () => {
    const t = await on.open();
    for (const what of ["do:slow", "do:fail"]) {
      await t.send(what);
      await t.is("working");
      const ms = await t.is("idle");
      took(`${what} -> idle`, ms);
      await until(() => on.mac.thread(t.id)?.unread && on.phone.thread(t.id)?.unread, `unread after ${what}`, 3000);
      const at = Date.now();
      await t.patch({ read: true });
      await until(() => !on.mac.thread(t.id)?.unread && !on.phone.thread(t.id)?.unread, "read on both", 1000);
      took("read -> on both", Date.now() - at);
    }
  });

  test.concurrent("the files a turn changed", async () => {
    const t = await on.open({ worktree: true, title: "notes" });
    const changes = async () => (await on.api<ThreadChangesResponse>("GET", `/v1/threads/${t.id}/changes`)).changes;
    expect(await changes()).toMatchObject({ fileCount: 0, files: [] });
    await t.send("do:write");
    await t.is("working");
    await t.is("idle");
    expect(await changes()).toMatchObject({
      fileCount: 1,
      added: 3,
      files: [{ path: "notes.md", added: 3, uncommitted: true }],
    });
  });

  test.concurrent("claude killed in a terminal tab: idle on both", async () => {
    const { thread } = await on.api<{ thread: { id: string; tmuxPaneId: string } }>("POST", "/v1/threads", {
      projectId: on.projectId,
      kind: "terminal",
    });
    const t = on.thread(thread.id, thread.tmuxPaneId);
    await Bun.sleep(1000);
    t.type("claude");
    t.key("Enter");
    await t.ready();
    await t.send("do:nap");
    await t.is("working");
    await Bun.sleep(1000);
    const tty = t.tty();
    const pid = spawnSync("ps", ["-t", tty, "-o", "pid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .find((l) => l.includes("launch-settings.json"))
      ?.trim()
      .split(" ")[0];
    process.kill(Number(pid), "SIGKILL");
    took("killed -> idle on both", await t.is("idle", 5000));
    expect((await t.now()).claudeRunning).toBeFalsy();
  });
});

describe.skipIf(!claude)("the daemon goes away and comes back", () => {
  test.concurrent("restarted in the middle of turns: every status becomes right by itself", async () => {
    const on = await startRealClaude(claude, "restart");
    try {
      const [ends, goesOn, queued, begins, rests] = await Promise.all(Array.from({ length: 5 }, () => on.open()));
      if (!ends || !goesOn || !queued || !begins || !rests) throw new Error("no threads");
      await queued.send("do:long");
      await queued.is("working");
      await Bun.sleep(1000);
      await queued.send("do:nap queued", { whileWorking: "queue" });
      await Promise.all([ends.send("do:slow"), goesOn.send("do:nap")]);
      await Promise.all([ends.is("working"), goesOn.is("working")]);
      await Bun.sleep(1000);
      await on.stopDaemon();
      begins.type("do:nap typed");
      await Bun.sleep(300);
      begins.key("Enter");
      await Bun.sleep(3000); // `ends` ends, `begins` works
      const at = Date.now();
      await on.start();
      took("the daemon is back", Date.now() - at);
      const back = Date.now();
      await Promise.all([ends.is("idle", 5000), begins.is("working", 5000), goesOn.is("working", 5000)]);
      took("back -> every status right", Date.now() - back);
      await until(() => on.mac.thread(ends.id)?.unread, "the turn that ended meanwhile is unread", 2000);
      expect(rests.statuses(at)).toEqual([]);
      await goesOn.is("idle", 15_000);
      await on.read("do:nap queued");
      await Bun.sleep(2500);
      expect(on.mac.thread(queued.id)?.status).toBe("working");
      await Promise.all([queued, begins].map((t) => t.is("idle", 25_000)));
      expect(queued.statuses(at)).toEqual(["idle"]);
      expect((await queued.said()).filter((m) => m.includes("queued"))).toEqual(["do:nap queued"]);
    } finally {
      await on.close();
    }
  });

  test.concurrent("tmux is gone too, as after a restart of the Mac: a thread never used starts, one that was resumes", async () => {
    const on = await startRealClaude(claude, "reboot");
    try {
      const [fresh, used] = [await on.open(), await on.open()];
      await used.send("do:slow remember");
      await used.is("working");
      await used.is("idle");
      await on.stopDaemon();
      on.tmux("kill-server");
      await Bun.sleep(1500); // its claudes are gone too, not "open elsewhere"
      await on.start();
      for (const { id } of [fresh, used]) {
        expect(on.mac.thread(id)?.status).toBe("dormant");
        const at = Date.now();
        expect(await on.api("POST", `/v1/threads/${id}/open`)).toMatchObject({ httpStatus: 200 });
        const t = on.thread(id, on.mac.thread(id)?.tmuxPaneId as string);
        await until(() => /^❯\s*$/m.test(t.screen()), "Claude Code is ready");
        took("open -> its prompt", Date.now() - at);
        await Bun.sleep(1000);
        expect(on.mac.thread(id)?.status).toBe("idle");
        await t.send("do:slow go on");
        await t.is("working");
        await t.is("idle");
        expect(await t.said()).toEqual([...(id === used.id ? ["do:slow remember"] : []), "do:slow go on"]);
      }
    } finally {
      await on.close();
    }
  });

  test.concurrent("the last release's threads, conversations and settings are there after the upgrade", async () => {
    const tag = spawnSync("git", ["-C", ROOT, "describe", "--tags", "--abbrev=0"], { encoding: "utf8" }).stdout.trim();
    const old = tempDir("release-");
    spawnSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${tag} | tar -x -C "${old}"`]);
    // The packages it was installed with: this checkout's, with their links between workspaces.
    symlinkSync(join(ROOT, "node_modules"), join(old, "node_modules"));
    for (const dir of ["apps/daemon", "packages/hooks", "packages/mcp", "packages/protocol"]) {
      const from = join(ROOT, dir, "node_modules");
      if (existsSync(from)) cpSync(from, join(old, dir, "node_modules"), { recursive: true, verbatimSymlinks: true });
    }
    const on = await startRealClaude(claude, "upgrade", { main: join(old, "apps/daemon/src/cli/main.ts") });
    try {
      const t = await on.open({ title: "Fix the login" });
      const fresh = await on.open();
      await t.send("do:slow before the upgrade");
      await t.is("working");
      await t.is("idle");
      await t.patch({ pinned: true, icon: "bug" });
      const state = () => on.api<StateSnapshot>("GET", "/v1/state");
      const before = await state();
      await on.stopDaemon();
      await on.start(join(ROOT, "apps/daemon/src/cli/main.ts"));
      const after = await state();
      expect(after.projects).toMatchObject(before.projects);
      const byId = (s: StateSnapshot) => [...s.threads].sort((a, b) => a.id.localeCompare(b.id));
      expect(byId(after)).toMatchObject(byId(before));
      expect(await t.said()).toEqual(["do:slow before the upgrade"]);
      // Claude Code still runs with the old hooks; both threads take prompts.
      for (const thread of [t, fresh]) {
        await thread.send("do:slow after");
        await thread.is("working");
        await thread.is("idle");
        await until(() => on.phone.thread(thread.id)?.unread, "unread", 2000);
      }
    } finally {
      await on.close();
    }
  });
});

describe.skipIf(!claude)("no gh", () => {
  test.concurrent("pull requests: nothing to show and nothing said about it", async () => {
    const bin = tempDir("bin-");
    mkdirSync(bin, { recursive: true });
    for (const name of ["tmux", "git", "bun"]) symlinkSync(Bun.which(name) as string, join(bin, name));
    const on = await startRealClaude(claude, "alone", { path: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` });
    try {
      on.git("remote", "add", "origin", "https://github.com/example/shop.git");
      const t = await on.open({ worktree: true, title: "login" });
      await t.send("do:slow");
      await t.is("working");
      await t.is("idle");
      await Bun.sleep(4000);
      expect((await on.api<StateSnapshot>("GET", "/v1/state")).pullRequests ?? []).toEqual([]);
      expect(on.phone.events.some((e) => e.type === "thread.pullRequests")).toBe(false);
      expect(
        on
          .log()
          .split("\n")
          .filter((l) => /pull|\bgh\b/i.test(l)),
      ).toEqual([]);
    } finally {
      await on.close();
    }
  });
});
