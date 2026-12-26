/**
 * Screen classification (D25.2, D30), Q10 prompt rules, and the gated injection (D25) against a recording fake
 * tmux, plus one end-to-end paste into a fake TUI on a private tmux socket.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptRequest, ThreadStatus } from "@ccx/protocol";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import { type ModelChoice, PromptInjector, type PromptTarget } from "./inject";
import {
  agentList,
  classifyScreen,
  modelPicker,
  modelSwitchQuestion,
  nonDimText,
  openTitle,
  showsQueue,
  showsStash,
  stripAnsi,
} from "./screen";
import { createTmuxServer } from "./server";
import { killTestServer, privateSocket, waitUntil, writeFakeTui } from "./testkit";
import { promptText, sanitizePaste } from "./text";

setDefaultTimeout(20_000);

const IDLE = ["✻ Worked for 3s · done", "", "────────", "❯ ", "────────", "  ? for shortcuts"].join("\n");
const SUGGESTION = ["────────", "❯ \x1b[2mtry whoami again\x1b[0m", "────────"].join("\n");
const TYPED = ["────────", "❯ half-typed text", "────────"].join("\n");
const PERMISSION = [
  "Bash command",
  "  rm -rf build",
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. No",
  "Esc to cancel · Tab to amend",
].join("\n");
const TYPEAHEAD = ["Send or clear your message to answer · ctrl+s to stash", "❯ say hi"].join("\n");
const TRUST = [
  "Quick safety check: Is this a project you created or one you trust?",
  "❯ No, exit",
  "  Yes, I trust this folder and its repository",
].join("\n");
const BUSY = ["✻ Cogitating… (esc to interrupt)", "❯ ", ""].join("\n");

// As Claude Code draws them (2.1.3xx): the footer drops "esc to interrupt" while the box has text.
const RULE = "─".repeat(40);
const box = (text: string, footer: string) => [RULE, `❯ ${text}`, RULE, `  ⏵⏵ auto mode on ${footer}`];
const WORKING = ["⏺ Reply line 1.", ...box("\x1b[7m \x1b[0m", "· esc to interrupt · ← fo…")].join("\n");
const WORKING_TYPED = ["⏺ Reply line 1.", ...box("second", "(shift+tab to cycle)")].join("\n");
const QUEUED = [
  "⏺ Reply line 1.",
  "❯ second",
  "  ⎿  Queued · ctrl+x ctrl+s to send now",
  ...box("\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m", "· esc to interrupt"),
].join("\n");

/** Screens of the real Claude Code 2.1.356: `=== <state> <name> <columns>`, then the screen. */
const REAL = readFileSync(join(import.meta.dir, "../../test/fixtures/claude-screens.txt"), "utf8")
  .split(/^=== /m)
  .slice(1)
  .map((part) => {
    const [head = "", ...lines] = part.split("\n");
    const [state, name, columns] = head.split(" ");
    return { state, id: `${name} ${columns}`, screen: lines.join("\n") };
  });
const real = (id: string) => REAL.find((r) => r.id === id)?.screen as string;

/** The box and the list of agents below it, Claude Code 2.1.358: `=== <name>`, then the screen. */
const LISTS = new Map(
  readFileSync(join(import.meta.dir, "../../test/fixtures/claude-agent-list.txt"), "utf8")
    .split(/^=== /m)
    .slice(1)
    .map((part): [string, string] => [part.slice(0, part.indexOf("\n")), part.slice(part.indexOf("\n") + 1)]),
);

const NAMED = `${"─".repeat(24)} Fix the login ─`;

describe("classifyScreen", () => {
  test("a chat that quotes a dialog is not one; a dialog over a draft is", () => {
    const chat = ["⏺ I can remove it.", "  Do you want to proceed? (esc to cancel)", "  Do you trust this folder?"];
    expect(classifyScreen([...chat, ...box("", "")].join("\n"))).toBe("ready");
    expect(classifyScreen([...chat, NAMED, ...box("", "· esc to interrupt").slice(1)].join("\n"))).toBe("busy");
    const over = [...PERMISSION.split("\n").slice(0, 3), "   1. Yes", "  Send or clear your message to answer"];
    expect(classifyScreen([...over, ...box("typed ahead", "")].join("\n"))).toBe("dialog");
    // The last choice of a question sits below a rule of its own.
    const question = ["Which one?", "  1. Red", RULE, "❯ 2. Chat about this", "", "Enter to select · Esc to cancel"];
    expect(classifyScreen(question.join("\n"))).toBe("dialog");
  });

  test("a narrow pane cuts the footer", () => {
    for (const footer of ["· esc to interrupt…", "· esc to inter…", "· esc to…"]) {
      expect(classifyScreen(box("", footer).join("\n"))).toBe("busy");
    }
    expect(classifyScreen(box("", "· ← for …").join("\n"))).toBe("ready");
  });

  test("states", () => {
    expect(classifyScreen(IDLE)).toBe("ready");
    expect(classifyScreen(SUGGESTION)).toBe("ready"); // dim suggestion: Enter would not submit it
    expect(classifyScreen(TYPED)).toBe("input_pending");
    expect(classifyScreen(PERMISSION)).toBe("dialog");
    expect(classifyScreen(TYPEAHEAD)).toBe("dialog");
    expect(classifyScreen(TRUST)).toBe("trust");
    expect(classifyScreen(BUSY)).toBe("busy");
    expect(classifyScreen(WORKING)).toBe("busy");
    expect(classifyScreen(WORKING_TYPED)).toBe("input_pending");
    expect(classifyScreen(QUEUED)).toBe("busy");
    expect([WORKING, QUEUED].map(showsQueue)).toEqual([false, true]);
    expect(showsStash(["  ctrl+y to… · draft stashed", ...box("", "")].join("\n"))).toBe(true);
    // A chat about it is not it.
    expect(showsStash(["⏺ It says draft stashed", "  above the box.", ...box("", "")].join("\n"))).toBe(false);
    expect(classifyScreen(`press esc to interrupt it\n${"line\n".repeat(8)}${IDLE}`)).toBe("ready");
    expect(classifyScreen("ccx · thread x · waiting for tab to open")).toBe("unknown");
    expect(classifyScreen("")).toBe("unknown");
  });

  test("Claude Code's panels, pickers and dialogs, wide and narrow", () => {
    expect(REAL.length).toBeGreaterThan(50);
    for (const { state, id, screen } of REAL) expect(`${id}: ${classifyScreen(screen)}`).toBe(`${id}: ${state}`);
    // Named in a chat above the box, or above a permission: not open.
    const quoted = `${real("cost 100")}\n`;
    expect(classifyScreen(quoted + box("", "").join("\n"))).toBe("ready");
    expect(classifyScreen(quoted + real("permission 100"))).toBe("dialog");
    expect(
      ["login 40", "permission 40", "question 100", "plan 40", "cost 40"].map((id) => openTitle(real(id))),
    ).toEqual(["Login", "Bash command", "Ask · Colour", "Ready to code?", "Settings"]);
  });

  test("ANSI handling", () => {
    expect(stripAnsi("\x1b[1;38;5;2mhi\x1b[0m \x1b]0;title\x07there")).toBe("hi there");
    expect(nonDimText("a\x1b[2mdim\x1b[22mb\x1b[38;2;2;2;2mc")).toBe("abc");
    expect(classifyScreen("│ \x1b[1m❯\x1b[0m \x1b[7m \x1b[0m │")).toBe("ready");
    expect(classifyScreen("\x1b[38;5;2m❯\x1b[0m text")).toBe("input_pending");
  });
});

describe("Q10 / C22 prompt text", () => {
  test("rules", () => {
    expect(promptText("hello")).toBe("hello");
    expect(promptText("/compact")).toBe(" /compact");
    expect(promptText("  /x")).toBe("  /x");
    expect(promptText("/compact", { asCommand: true })).toBe("/compact");
    expect(promptText("!ls", { asCommand: true })).toBe("!ls");
    expect(() => promptText("!ls")).toThrow(CcxError);
    expect(() => promptText(" !ls")).toThrow(/asCommand/);
    expect(() => promptText("\x1b\x00 ")).toThrow(/empty/);
    expect(sanitizePaste("a\x1b[201~b‮c⁦d\te\nf")).toBe("a[201~bcd\te\nf");
  });
});

/** Fake TmuxServerControl: a scripted sequence of screens and a call log. */
function fakeTmux(screens: string[]) {
  const calls: string[] = [];
  let i = 0;
  return {
    calls,
    async capturePane(paneId: string) {
      calls.push(`capture ${paneId}`);
      const s = screens[Math.min(i, screens.length - 1)] ?? "";
      i++;
      return s;
    },
    async pasteBracketed(paneId: string, text: string, opts: { guard?: () => Promise<boolean> } = {}) {
      if (opts.guard && !(await opts.guard())) throw new CcxError("conflict", "pane changed before the paste");
      calls.push(`paste ${paneId} ${JSON.stringify(text)}`);
    },
    async sendKeysToPane(paneId: string, keys: readonly string[]) {
      calls.push(`keys ${paneId} ${keys.join(" ")}`);
    },
  };
}

const target = (status: ThreadStatus = "idle", permissionPending = false): PromptTarget => ({
  threadId: "thr_1",
  paneId: "%4",
  status,
  permissionPending,
});

async function code(p: Promise<unknown>): Promise<string | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => (e instanceof CcxError ? e.code : String(e)),
  );
}

describe("PromptInjector (D25)", () => {
  test("idle + ready: paste, re-check, Enter", async () => {
    const tmux = fakeTmux([IDLE, TYPED]);
    const res = await new PromptInjector({ tmux, settleMs: 0 }).inject(target(), { text: "/review" });
    expect(res).toEqual({ ok: true, delivery: "submitted" });
    expect(tmux.calls).toEqual(["capture %4", 'paste %4 " /review"', "capture %4", "keys %4 Enter"]);
  });

  test("a dialog that opens between paste and Enter leaves the text pending (no Enter)", async () => {
    const tmux = fakeTmux([IDLE, PERMISSION]);
    const res = await new PromptInjector({ tmux, settleMs: 0 }).inject(target(), { text: "go on" });
    expect(res).toEqual({ ok: true, delivery: "pending" });
    expect(tmux.calls.some((c) => c.startsWith("keys"))).toBe(false);
  });

  test("terminal threads: nothing is typed unless claude owns the pane, before the paste and before Enter", async () => {
    // A shell prompt that looks like claude's (`❯ `) while claude is not the foreground job.
    const shell = fakeTmux([IDLE, TYPED]);
    const owns = (answers: boolean[]) => async () => answers.shift() ?? false;
    expect(
      await code(
        new PromptInjector({ tmux: shell, settleMs: 0 }).inject(
          { ...target(), claudeOwnsPane: owns([false]) },
          { text: "rm -rf ~" },
        ),
      ),
    ).toBe("conflict");
    expect(shell.calls.some((c) => c.startsWith("paste") || c.startsWith("keys"))).toBe(false);
    // claude exits between the first check and the paste (multiline text would run line by line in a shell):
    // the check right before paste-buffer stops it.
    const early = fakeTmux([IDLE, TYPED]);
    expect(
      await code(
        new PromptInjector({ tmux: early, settleMs: 0 }).inject(
          { ...target(), claudeOwnsPane: owns([true, false]) },
          { text: "make\nrm -rf build" },
        ),
      ),
    ).toBe("conflict");
    expect(early.calls.some((c) => c.startsWith("paste") || c.startsWith("keys"))).toBe(false);
    // claude exits between paste and Enter: no Enter.
    const racing = fakeTmux([IDLE, TYPED]);
    expect(
      await code(
        new PromptInjector({ tmux: racing, settleMs: 0 }).inject(
          { ...target(), claudeOwnsPane: owns([true, true, false]) },
          { text: "ls" },
        ),
      ),
    ).toBe("conflict");
    expect(racing.calls.some((c) => c.startsWith("keys"))).toBe(false);
    const ok = fakeTmux([IDLE, TYPED]);
    expect(
      await new PromptInjector({ tmux: ok, settleMs: 0 }).inject(
        { ...target(), claudeOwnsPane: owns([true, true, true]) },
        { text: "hi" },
      ),
    ).toEqual({ ok: true, delivery: "submitted" });
  });

  test("submit:false pastes only", async () => {
    const tmux = fakeTmux([IDLE]);
    expect(await new PromptInjector({ tmux, settleMs: 0 }).inject(target(), { text: "x", submit: false })).toEqual({
      ok: true,
      delivery: "pending",
    });
    expect(tmux.calls).toEqual(["capture %4", 'paste %4 "x"']);
  });

  test("refusals: status, pending permission, dialog/trust/type-ahead/busy screens, `!` without asCommand", async () => {
    for (const status of ["needs_input", "working", "dormant", "exited", "failed"] as const) {
      const tmux = fakeTmux([IDLE]);
      expect(await code(new PromptInjector({ tmux, settleMs: 0 }).inject(target(status), { text: "x" }))).toBe(
        "conflict",
      );
      expect(tmux.calls).toEqual([]);
    }
    const t = fakeTmux([IDLE]);
    expect(await code(new PromptInjector({ tmux: t, settleMs: 0 }).inject(target("idle", true), { text: "x" }))).toBe(
      "conflict",
    );
    for (const screen of [PERMISSION, TRUST, TYPED, TYPEAHEAD, BUSY, ""]) {
      const tmux = fakeTmux([screen]);
      expect(await code(new PromptInjector({ tmux, settleMs: 0 }).inject(target(), { text: "x" }))).toBe("conflict");
      expect(tmux.calls.filter((c) => !c.startsWith("capture"))).toEqual([]);
    }
    // The turn is over and its Stop hooks still run: a moment later the box is ready.
    const ending = fakeTmux([BUSY, BUSY, IDLE, TYPED]);
    const sent = await new PromptInjector({ tmux: ending, settleMs: 0 }).inject(target(), { text: "x" });
    expect(sent.delivery).toBe("submitted");
    const bang = fakeTmux([IDLE]);
    expect(await code(new PromptInjector({ tmux: bang, settleMs: 0 }).inject(target(), { text: "!rm -rf /" }))).toBe(
      "bad_request",
    );
    expect(bang.calls).toEqual([]);
    const ok = fakeTmux([IDLE, TYPED]);
    await new PromptInjector({ tmux: ok, settleMs: 0 }).inject(target("done"), { text: "!ls", asCommand: true });
    expect(ok.calls).toContain('paste %4 "!ls"');
  });

  test("whileWorking: a busy claude takes the prompt into its queue", async () => {
    const tmux = fakeTmux([WORKING, WORKING_TYPED]);
    const inject = new PromptInjector({ tmux, settleMs: 0 });
    expect(await inject.inject(target("working"), { text: "second", whileWorking: "queue" })).toEqual({
      ok: true,
      delivery: "queued",
    });
    expect(tmux.calls).toEqual(["capture %4", 'paste %4 "second"', "capture %4", "keys %4 Enter"]);
    // Idle: an ordinary prompt.
    const idle = fakeTmux([IDLE, TYPED]);
    const res = await new PromptInjector({ tmux: idle, settleMs: 0 }).inject(target(), {
      text: "x",
      whileWorking: "queue",
    });
    expect(res.delivery).toBe("submitted");
    // Someone is typing in the terminal, or a dialog is open: refused as ever.
    for (const screen of [WORKING_TYPED, PERMISSION]) {
      const t = fakeTmux([screen]);
      const p = new PromptInjector({ tmux: t, settleMs: 0 }).inject(target("working"), {
        text: "x",
        whileWorking: "interrupt",
      });
      expect(await code(p)).toBe("conflict");
      expect(t.calls.filter((c) => !c.startsWith("capture"))).toEqual([]);
    }
  });

  test("makeRoom: text left in the box goes to Claude Code's stash, never into the prompt", async () => {
    const send = async (screens: string[], status: ThreadStatus, req: Partial<PromptRequest> = {}) => {
      const tmux = fakeTmux(screens);
      const res = await new PromptInjector({ tmux, settleMs: 0 })
        .inject(target(status), { text: "x", ...req }, { makeRoom: true })
        .catch((e: CcxError) => ({ delivery: e.message }));
      const typed = tmux.calls.filter((c) => !c.startsWith("capture")).map((c) => c.split(" ").at(-1));
      return [res.delivery, typed];
    };
    const STASHED = ["        ◐ medium · /effort · draft stashed", ...box("", "")].join("\n");
    const STASHED_BUSY = ["        ◐ medium · /effort · draft stashed", ...box("", "· esc to interrupt")].join("\n");
    const sent = ["C-s", '"x"', "Enter"];
    expect(await send([TYPED, TYPED, STASHED, TYPED], "idle")).toEqual(["submitted", sent]);
    const queue = { whileWorking: "queue" } as const;
    expect(await send([WORKING_TYPED, WORKING_TYPED, STASHED_BUSY, WORKING_TYPED], "working", queue)).toEqual([
      "queued",
      sent,
    ]);
    // Send now: the draft is back in the box when the Esc comes, and nothing clears it.
    const queued = ["❯ x", "  ⎿  Queued · ctrl+x ctrl+s to send now", ...box("half-typed text", "")].join("\n");
    const now = { whileWorking: "interrupt" } as const;
    expect(await send([TYPED, TYPED, STASHED_BUSY, TYPED, queued, TYPED], "working", now)).toEqual([
      "submitted",
      [...sent, "Escape"],
    ]);
    // It would replace a draft stashed before; an older Claude Code has no stash: both refuse and say what is there.
    const two = ["        draft stashed", ...box("half-typed text", "")].join("\n");
    expect(await send([two], "idle")).toEqual([expect.stringMatching(/"half-typed text"\) and another draft/), []]);
    expect(await send([TYPED], "idle")).toEqual([expect.stringMatching(/could not be set aside/), ["C-s"]]);
    // Working after all, and nobody asked to queue: the draft goes back.
    expect(await send([TYPED, TYPED, STASHED_BUSY], "idle")).toEqual([
      expect.stringMatching(/is working/),
      ["C-s", "C-s"],
    ]);
    expect(await send([TYPED], "idle", { submit: false })).toEqual([expect.stringMatching(/already has text/), []]);
  });

  test("makeRoom: a panel is closed with Esc, one at a time; anything else in the way refuses and is named", async () => {
    const run = async (screens: string[], act: (i: PromptInjector) => Promise<unknown>) => {
      const tmux = fakeTmux(screens);
      const res = await act(new PromptInjector({ tmux, settleMs: 0 })).catch((e: CcxError) => e.message);
      return [res, tmux.calls.filter((c) => !c.startsWith("capture")).map((c) => c.split(" ").at(-1))];
    };
    const send =
      (status: ThreadStatus = "idle", req: Partial<PromptRequest> = {}, makeRoom = true) =>
      (i: PromptInjector) =>
        i.inject(target(status), { text: "x", ...req }, { makeRoom }).then((r) => r.delivery);
    const [cost, config] = [real("cost 40"), real("config 100")];
    expect(await run([cost, cost, IDLE, TYPED], send())).toEqual(["submitted", ["Escape", '"x"', "Enter"]]);
    // Two steps; an Esc the screen has not answered is not followed by another.
    expect(await run([config, config, cost, cost, IDLE, TYPED], send())).toEqual([
      "submitted",
      ["Escape", "Escape", '"x"', "Enter"],
    ]);
    expect(await run([cost], send())).toEqual([expect.stringMatching(/shows a panel \("Settings"\)/), ["Escape"]]);
    // Gone by itself: no Esc for the turn below it. A draft below it is kept too.
    expect(await run([cost, WORKING, WORKING_TYPED], send("working", { whileWorking: "queue" }))).toEqual([
      "queued",
      ['"x"', "Enter"],
    ]);
    const stashed = ["  draft stashed", ...box("", "")].join("\n");
    expect(await run([cost, cost, TYPED, TYPED, stashed, TYPED], send())).toEqual([
      "submitted",
      ["Escape", "C-s", '"x"', "Enter"],
    ]);
    // A dialog below it, no permission to make room, and everything that is no such panel.
    const permission = real("permission 40");
    expect(await run([cost, cost, permission], send())).toEqual([expect.stringMatching(/"Bash command"/), ["Escape"]]);
    expect((await run([cost], send("idle", {}, false)))[1]).toEqual([]);
    for (const { state, id, screen } of REAL.filter((r) => r.state !== "panel")) {
      const [message, typed] = await run([screen], send());
      expect([id, typed]).toEqual([id, []]);
      if (state !== "trust") expect(message).toContain(`("${openTitle(screen)}")`);
    }

    const stop = (status: ThreadStatus) => (i: PromptInjector) => i.interrupt(target(status));
    expect(await run([cost, cost, IDLE], stop("idle"))).toEqual([false, ["Escape"]]);
    expect(await run([cost, cost, WORKING, IDLE], stop("working"))).toEqual([true, ["Escape", "Escape"]]);
    expect(await run([cost, cost, IDLE], stop("working"))).toEqual([true, ["Escape"]]);
    expect((await run([real("login 100")], stop("idle")))[1]).toEqual([]);
  });

  test("chooseModel: the picker's `s`, never Enter or a number; what does not follow is closed", async () => {
    expect(modelPicker(real("model 40"))).toEqual({ row: 1, label: "Default", current: true, effort: "medium" });
    expect(modelPicker(real("model-notice 40"))).toEqual({ row: 4, label: "Sonnet", current: true, effort: "low" });
    expect(modelPicker(real("model-notice 60"))).toEqual({ row: 4, label: "Sonnet", current: false, effort: "high" });
    // Ten models and more: the numbers line up.
    const long = real("model 40").replace(/^( {2}[❯ ] \d\.) /gm, "$1  ");
    expect(modelPicker(long)).toEqual({ row: 1, label: "Default", current: true, effort: "medium" });
    expect(modelPicker(real("theme 100"))).toBeUndefined();
    const why = modelSwitchQuestion(real("switch-model 40"));
    expect(why).toMatch(
      /^Your next response will be slower and use more tokens\. This .* Haiku 5\.5 means .*re-read\.$/,
    );
    expect(modelSwitchQuestion(real("switch-model 100").replace("❯ 1.", "  1."))).toBeUndefined();

    const models = ["Default (recommended)", "Opus", "Haiku"];
    const levels = ["low", "medium", "high"];
    const run = async (want: ModelChoice, opts: { asks?: boolean; stuck?: boolean; dialog?: boolean } = {}) => {
      const keys: string[] = [];
      let [open, row, effort] = ["box", 0, 1];
      const screen = () => {
        if (open === "box") return IDLE;
        if (open === "asks") return real("switch-model 100");
        if (open === "dialog") return PERMISSION;
        const rows = models.map((m, i) => `  ${i === row ? "❯" : " "} ${i + 1}. ${m}${i === 0 ? " ✔" : ""}  About it`);
        return ["▔".repeat(40), "  Select model", ...rows, `  ◐ ${levels[effort]} effort ←/→ to adjust`].join("\n");
      };
      const injector = new PromptInjector({
        settleMs: 0,
        tmux: {
          capturePane: async () => screen(),
          pasteBracketed: async (_pane, text) => void keys.push(text),
          sendKeysToPane: async (_pane, [key = ""]) => {
            keys.push(key);
            if (open === "box") open = opts.dialog ? "dialog" : "picker";
            else if (open === "asks") open = key === "Enter" ? "box" : "picker";
            else if (key === "Escape") open = "box";
            else if (key === "s") open = opts.asks ? "asks" : "box";
            else if (opts.stuck) return;
            else if (key === "Down" || key === "Up") row += key === "Down" ? 1 : -1;
            else effort += key === "Right" ? 1 : -1;
          },
        },
      });
      const res = await injector.chooseModel(target("idle"), want).catch((e: CcxError) => e.message);
      expect(keys.splice(0, 2)).toEqual(["/model", "Enter"]);
      return [res, keys];
    };
    const haiku = { row: 3, label: "Haiku" };
    const low = { level: "low", levels };
    expect(await run({ model: haiku, effort: low })).toEqual([{ applied: true }, ["Down", "Down", "Left", "s"]]);
    expect(await run({ effort: low })).toEqual([{ applied: true }, ["Left", "s"]]);
    expect(await run({ model: haiku }, { asks: true })).toEqual([
      { applied: false, confirm: expect.stringContaining("re-read") },
      ["Down", "Down", "s", "Escape", "Escape"],
    ]);
    const yes = await run({ model: haiku, confirm: true }, { asks: true });
    expect(yes).toEqual([{ applied: true }, ["Down", "Down", "s", "Enter"]]);
    expect(await run({ model: { row: 3, label: "Fable" } })).toEqual([
      expect.stringContaining("was not changed"),
      ["Down", "Down", "Escape"],
    ]);
    expect(await run({ effort: { level: "max", levels: [...levels, "max"] } }, { stuck: true })).toEqual([
      expect.stringContaining("was not changed"),
      ["Right", "Escape"],
    ]);
    expect(await run({ effort: low }, { dialog: true })).toEqual([expect.stringContaining("was not changed"), []]);
  });

  test("whileWorking interrupt: Esc only once the prompt is in the queue", async () => {
    const send = async (after: string) => {
      const tmux = fakeTmux([WORKING, WORKING_TYPED, after]);
      const res = await new PromptInjector({ tmux, settleMs: 0 }).inject(target("working"), {
        text: "second",
        whileWorking: "interrupt",
      });
      return [res.delivery, tmux.calls.includes("keys %4 Escape")];
    };
    expect(await send(QUEUED)).toEqual(["submitted", true]);
    expect(await send(WORKING)).toEqual(["queued", false]); // read already: Esc would stop its own turn
    expect(await send(IDLE)).toEqual(["submitted", false]);
    expect(await send(PERMISSION)).toEqual(["submitted", false]); // Esc would answer the dialog
  });

  test("agentList: whom the box talks to and where the keys are; its rows are not the input box", () => {
    const seen = [...LISTS].map(([name, screen]) => [name, agentList(screen), classifyScreen(screen)]);
    expect(seen).toEqual([
      ["main", { shown: "main" }, "ready"],
      ["list-main", { shown: "main", at: "main" }, "ready"],
      ["list-agent", { shown: "main", at: "agent" }, "ready"],
      ["agent", { shown: "agent" }, "ready"],
      ["agent-list", { shown: "agent", at: "agent" }, "ready"],
      ["agent-draft", { shown: "agent" }, "input_pending"],
      ["agent-draft-list", { shown: "agent", at: "main" }, "input_pending"],
      ["agent-lines", { shown: "agent" }, "input_pending"],
      ["agent-narrow", { shown: "agent", at: "main" }, "input_pending"],
    ]);
    expect(agentList(IDLE)).toBeUndefined();
    // A status line with a branch, and a draft that looks like a row.
    expect(agentList([IDLE, "  ● main", "  ⏵⏵ auto mode on"].join("\n"))).toBeUndefined();
    expect(classifyScreen(box("◯ main", "").join("\n"))).toBe("input_pending");
  });

  /** Claude Code with `agents` agents, on screen the one numbered `shown` (0: main) and the keys on row `at`. */
  function withAgents(agents: number, shown: number, at?: number, opts: { box?: string; stuck?: boolean } = {}) {
    const did: string[] = [];
    let text = opts.box ?? "";
    const screen = () => {
      const row = (i: number) =>
        `${i === at ? "❯" : " "} ${i === shown ? "⏺" : "◯"} ${i ? `general-purpose  Running step ${i}` : "main"}`;
      return [
        shown ? `${RULE} Job ${shown} ─` : RULE,
        `❯ ${text}`,
        RULE,
        "  ⏵⏵ auto mode on",
        "",
        ...Array.from({ length: agents + 1 }, (_, i) => row(i)),
      ].join("\n");
    };
    const press = (key: string) => {
      if (opts.stuck) return void did.push(key);
      if (key === "Escape") did.push(shown ? `stopped ${shown}` : "stopped main");
      else if (key === "C-s") text = "";
      else if (key === "Down") at = at === undefined ? 0 : Math.min(at + 1, agents);
      else if (key === "Up") at = at ? at - 1 : undefined;
      else if (key === "Enter" && at !== undefined) shown = at;
      else if (key === "Enter") {
        did.push(`${text} → ${shown || "main"}`);
        text = "";
      }
    };
    const tmux = {
      capturePane: async () => screen(),
      pasteBracketed: async (_pane: string, pasted: string) => {
        [text, at] = [pasted, undefined];
      },
      sendKeysToPane: async (_pane: string, keys: readonly string[]) => {
        for (const key of keys) press(key);
      },
    };
    return { did, state: () => ({ shown, at, text }), injector: new PromptInjector({ tmux, settleMs: 0 }) };
  }

  test("a prompt goes to the conversation, not to the agent its terminal shows", async () => {
    for (const [shown, at] of [[0], [0, 0], [0, 7], [3], [7, 7], [1, 0], [30, 30]] as [number, number?][]) {
      const t = withAgents(30, shown, at);
      expect((await t.injector.inject(target(), { text: "hi" })).delivery).toBe("submitted");
      expect(t.did).toEqual(["hi → main"]);
    }
    // A draft is set aside there, and is never sent on the way.
    const drafted = withAgents(3, 2, undefined, { box: "half a thought" });
    await drafted.injector.inject(target(), { text: "hi" }, { makeRoom: true });
    expect(drafted.did).toEqual(["hi → main"]);
    // The list does not follow: nothing is typed, no Enter.
    const stuck = withAgents(3, 2, undefined, { stuck: true });
    expect(await code(stuck.injector.inject(target(), { text: "hi" }))).toBe("conflict");
    expect(new Set(stuck.did)).toEqual(new Set(["Down"]));
    const stuckAtMain = withAgents(3, 2, 0, { stuck: true });
    expect(await code(stuckAtMain.injector.inject(target(), { text: "hi" }))).toBe("conflict");
    expect(stuckAtMain.did).toEqual(["Enter"]);
  });

  test("viewAgent: the terminal shows that agent, the keys back in the box; else main", async () => {
    for (const [from, at] of [[0], [0, 2], [5], [30, 30]] as [number, number?][]) {
      const t = withAgents(30, from, at, { box: "half a thought" });
      await t.injector.viewAgent(target("working"), [{ row: 6, label: "Job 7" }]);
      expect(t.state()).toEqual({ shown: 7, at: undefined, text: "half a thought" });
      await t.injector.viewMain(target("working"));
      expect(t.state()).toEqual({ shown: 0, at: undefined, text: "half a thought" });
      expect(t.did).toEqual([]);
    }
    // Two that have ended are still listed above it.
    const late = withAgents(5, 0);
    await late.injector.viewAgent(target(), [{ row: 1, label: "Job 4" }]);
    expect(late.state().shown).toBe(4);
    const gone = withAgents(3, 0);
    expect(await code(gone.injector.viewAgent(target(), [{ row: 0, label: "Another job" }]))).toBe("conflict");
    expect(gone.state()).toEqual({ shown: 0, at: undefined, text: "" });
    // An agent's own agents: `├ ◯`, listed while it is on screen.
    const nested = [
      `${RULE} Job 1 ─`,
      "❯ ",
      RULE,
      "",
      "  ◯ main",
      "  ⏺ general-purpose  Step",
      "❯ ├ ◯ general-purpose  Step",
    ];
    expect(agentList(nested.join("\n"))).toEqual({ shown: "agent", at: "agent" });
    const none = fakeTmux([IDLE]);
    const plain = new PromptInjector({ tmux: none, settleMs: 0 });
    expect(await code(plain.viewAgent(target(), [{ row: 0, label: "Job 1" }]))).toBe("conflict");
  });

  test("interrupt stops the conversation, not the agent its terminal shows", async () => {
    const working = withAgents(3, 2);
    expect(await working.injector.interrupt(target("working"))).toBe(true);
    expect(working.did).toEqual(["stopped main"]);
    const idle = withAgents(3, 2);
    expect(await idle.injector.interrupt(target("idle"))).toBe(false);
    expect(idle.did).toEqual([]);
  });

  test("interrupt: one Esc to a working claude, nothing when idle, never to a dialog", async () => {
    const stop = async (screen: string, t: PromptTarget) => {
      const tmux = fakeTmux([screen]);
      const res = await new PromptInjector({ tmux, settleMs: 0 }).interrupt(t).catch((e: CcxError) => e.code);
      return [res, tmux.calls.filter((c) => c.startsWith("keys"))];
    };
    expect(await stop(WORKING, target("working"))).toEqual([true, ["keys %4 Escape"]]);
    expect(await stop(WORKING_TYPED, target("working"))).toEqual([true, ["keys %4 Escape"]]);
    expect(await stop(WORKING, target("idle"))).toEqual([true, ["keys %4 Escape"]]); // the status lags
    expect(await stop(IDLE, target("idle"))).toEqual([false, []]);
    expect(await stop(PERMISSION, target("working"))).toEqual(["conflict", []]);
    expect(await stop(WORKING, target("working", true))).toEqual(["conflict", []]);
    const shell = { ...target("working"), claudeOwnsPane: async () => false };
    expect(await stop(WORKING, shell)).toEqual(["conflict", []]);
  });

  test("interrupt: a prompt Claude Code gives back leaves the box, the user's own text stays", async () => {
    const stop = async (...screens: string[]) => {
      const tmux = fakeTmux(screens);
      await new PromptInjector({ tmux, settleMs: 0 }).interrupt(target("working"));
      return tmux.calls.filter((c) => c.startsWith("keys")).map((c) => (c.includes("C-u") ? "clear" : c.slice(8)));
    };
    expect(await stop(WORKING, TYPED, IDLE)).toEqual(["Escape", "clear"]);
    expect(await stop(WORKING, IDLE)).toEqual(["Escape"]);
    expect(await stop(WORKING_TYPED, TYPED)).toEqual(["Escape"]);
  });

  test("interrupt: a menu over the box takes the first Esc, the turn the second", async () => {
    const MENU = ["  Settings  Status  Usage", "  ←/→ to switch · esc to close"].join("\n");
    const keys = async (...screens: string[]) => {
      const tmux = fakeTmux(screens);
      let pressed = 0;
      await new PromptInjector({ tmux, settleMs: 0 }).interrupt(target("working"), () => pressed++);
      expect(tmux.calls.filter((c) => c === "keys %4 Escape")).toHaveLength(pressed);
      return pressed;
    };
    expect(await keys(MENU, WORKING, IDLE)).toBe(2);
    expect(await keys(MENU, IDLE)).toBe(1); // the turn ended meanwhile
  });

  test("interrupt right after a prompt waits until it shows as working", async () => {
    const tmux = fakeTmux([IDLE, TYPED, TYPED, IDLE, WORKING, IDLE]);
    const inject = new PromptInjector({ tmux, settleMs: 0 });
    await inject.inject(target(), { text: "x" });
    expect(await inject.interrupt(target())).toBe(true);
    expect(tmux.calls.at(-2)).toBe("keys %4 Escape");
  });

  test("Q12: trust is answered only when the dialog shows, moving to Yes first", async () => {
    const yes = TRUST.replace("❯ No, exit", "  No, exit").replace("  Yes, I trust", "❯ Yes, I trust");
    const tmux = fakeTmux([TRUST, yes]);
    await new PromptInjector({ tmux, settleMs: 0 }).answerTrust("thr_1", "%4");
    expect(tmux.calls).toEqual(["capture %4", "keys %4 Down", "capture %4", "keys %4 Enter"]);
    expect(await code(new PromptInjector({ tmux: fakeTmux([IDLE]), settleMs: 0 }).answerTrust("t", "%4"))).toBe(
      "conflict",
    );
    // Selection did not move: never press Enter on "No, exit".
    const stuck = fakeTmux([TRUST, TRUST]);
    expect(await code(new PromptInjector({ tmux: stuck, settleMs: 0 }).answerTrust("t", "%4"))).toBe("conflict");
    expect(stuck.calls).not.toContain("keys %4 Enter");
  });
});

describe("PromptInjector against a fake TUI in real tmux", () => {
  const socket = privateSocket("inj");
  afterAll(() => killTestServer(socket));

  test("bracketed paste of hostile text reaches the TUI as one literal line", async () => {
    const tmux = createTmuxServer({ socket, sessionName: "ccx" });
    const { bin } = writeFakeTui();
    const cwd = tempDir("inj-");
    await tmux.newWindow("thr_inj", cwd, {}, [bin]);
    const ref = await tmux.paneRef("thr_inj");
    const pane = ref?.paneId as string;
    await waitUntil(async () => classifyScreen(await tmux.capturePane(pane, { ansi: true })) === "ready");
    const res = await new PromptInjector({ tmux, settleMs: 100 }).inject(
      { threadId: "thr_inj", paneId: pane, status: "idle" },
      { text: "/etc 3 \x1b[201~1\r$(id)" },
    );
    expect(res.delivery).toBe("submitted");
    const screen = await waitUntil(async () => {
      const s = await tmux.capturePane(pane);
      return s.includes("fake-tui got:") ? s : undefined;
    });
    expect(screen).toContain("fake-tui got:  /etc 3 [201~1");
  });
});
