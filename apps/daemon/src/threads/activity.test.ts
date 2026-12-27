import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadActivity } from "@ccx/protocol";
import { ManualClock } from "../clock";
import type { BusEvent } from "../events";
import { InMemoryEventBus } from "../events";
import { createStore } from "../store";
import { waitUntil } from "../tmux/testkit";
import {
  ActivityMonitor,
  parseActivity,
  parseActivityLine,
  parseDuration,
  parseTokenCount,
  showsTurnEnd,
} from "./activity";

const pane = (name: string) => readFileSync(join(import.meta.dir, "../../test/fixtures/panes", name), "utf8");

describe("parseActivity (fixtures)", () => {
  test("spinner line with timer and tokens", () => {
    expect(parseActivity(pane("working-ideating.txt"))).toEqual({
      state: "working",
      glyph: "✶",
      verb: "Ideating",
      elapsedSec: 17,
      tokens: 1500,
      tokensDirection: "down",
      text: "✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)",
    });
  });

  test("minutes, thousands separators, ↑ and extra meta parts", () => {
    expect(parseActivity(pane("working-long.txt"))).toMatchObject({
      state: "working",
      verb: "Spelunking",
      elapsedSec: 72,
      tokens: 12345,
      tokensDirection: "up",
    });
  });

  test("ANSI-coloured frame without a timer", () => {
    expect(parseActivity(pane("working-ansi.txt"))).toEqual({
      state: "working",
      glyph: "·",
      verb: "Brewing",
      text: "· Brewing… (esc to interrupt)",
    });
  });

  test("done line", () => {
    expect(parseActivity(pane("done-brewed.txt"))).toEqual({
      state: "done",
      glyph: "✻",
      verb: "Brewed",
      elapsedSec: 36,
      text: "✻ Brewed for 36s",
    });
  });

  test("idle screen and spinner-like transcript text far above the input box", () => {
    expect(parseActivity(pane("idle.txt"))).toBeUndefined();
    expect(parseActivity(pane("far-above.txt"))).toBeUndefined();
    expect(parseActivity("")).toBeUndefined();
  });
});

describe("parseActivityLine", () => {
  test("every spinner glyph Claude Code cycles through, and ASCII ellipsis", () => {
    for (const g of ["·", "✢", "✳", "✶", "✻", "✽", "*", "∗", "⏺"]) {
      expect(parseActivityLine(`${g} Clauding… (3s · esc to interrupt)`), g).toMatchObject({
        glyph: g,
        verb: "Clauding",
        elapsedSec: 3,
      });
    }
    expect(parseActivityLine("✢ Thinking...")).toMatchObject({ state: "working", verb: "Thinking" });
    expect(parseActivityLine("✢ Beboppin'… (2s)")).toMatchObject({ verb: "Beboppin'" });
    expect(parseActivityLine("  ✳ Reticulating splines… (1h 2m 3s · ↓ 2M tokens)")).toMatchObject({
      verb: "Reticulating splines",
      elapsedSec: 3723,
      tokens: 2_000_000,
    });
  });

  test("done variants", () => {
    expect(parseActivityLine("✻ Worked for 1m 5s")).toMatchObject({ state: "done", verb: "Worked", elapsedSec: 65 });
    expect(parseActivityLine("✻ Cogitated for 2m · 1 shell still running")).toMatchObject({ elapsedSec: 120 });
  });

  test("not activity", () => {
    for (const line of [
      "❯ Brewing… (3s)",
      "● Read(file.ts)",
      "⎿  Running…",
      "  ⎿  Tip: Use /statusline",
      "· lowercase… (3s)",
      "✻ Brewed for a while",
      "✶ Ideating… then some trailing prose without parens",
      "───────────────",
      "Brewing… (3s)",
    ]) {
      expect(parseActivityLine(line), line).toBeUndefined();
    }
  });

  test("durations and token counts", () => {
    expect(parseDuration("36s")).toBe(36);
    expect(parseDuration("1m 2s")).toBe(62);
    expect(parseDuration("2h")).toBe(7200);
    expect(parseDuration("esc to interrupt")).toBeUndefined();
    expect(parseDuration("")).toBeUndefined();
    expect(parseTokenCount("1.5", "k")).toBe(1500);
    expect(parseTokenCount("12,345", undefined)).toBe(12345);
  });
});

function setup(screens: Record<string, string>) {
  const clock = new ManualClock(1_700_000_000_000);
  const store = createStore({ path: ":memory:", clock });
  const bus = new InMemoryEventBus({ clock });
  const events: BusEvent[] = [];
  bus.subscribe((e) => {
    if (e.type === "thread.activity") events.push(e);
  });
  store.insertProject({ id: "prj_1", name: "p", repoPath: "/tmp/p", createdAt: 1, pinned: false });
  const base = {
    projectId: "prj_1",
    title: "t",
    kind: "task" as const,
    cwd: "/tmp/p",
    status: "idle" as const,
    sessionIds: [],
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
  store.insertThread({ ...base, id: "thr_a", tmuxWindow: "thr_a", tmuxPaneId: "%1" });
  store.insertThread({ ...base, id: "thr_b", tmuxWindow: "thr_b", tmuxPaneId: "%2" });
  let captures = 0;
  const over: string[] = [];
  const monitor = new ActivityMonitor({
    store,
    bus,
    clock,
    intervalMs: 0,
    settleDelaysMs: [1],
    onTurnOver: (id) => over.push(id),
    tmux: {
      async capturePane(paneId: string) {
        captures++;
        const s = screens[paneId];
        if (s === undefined) throw new Error("no pane");
        return s;
      },
    },
  });
  const setStatus = (id: string, status: "working" | "idle" | "exited") => {
    const before = store.getThread(id)?.status;
    store.updateThread(id, { status });
    bus.publish("thread.status", { threadId: id, status, ...(before ? { previousStatus: before } : {}) }, id);
  };
  return { store, monitor, bus, events, over, setStatus, clock, screens, captures: () => captures };
}

describe("ActivityMonitor", () => {
  const payloads = (events: BusEvent[]) =>
    events.map((e) => (e.payload as { activity?: ThreadActivity }).activity ?? null);

  test("polls only working threads, publishes changes only, picks up the done line, then stops", async () => {
    const s = setup({ "%1": pane("working-ideating.txt"), "%2": pane("idle.txt") });
    s.monitor.start();
    await s.monitor.tick();
    expect(s.captures()).toBe(0); // nothing working: no capture at all
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    await s.monitor.tick(); // same screen: no second event
    expect(payloads(s.events)).toHaveLength(1);
    expect(payloads(s.events)[0]).toMatchObject({
      threadId: "thr_a",
      state: "working",
      verb: "Ideating",
      elapsedSec: 17,
      startedAt: 1_700_000_000_000 - 17_000,
    });
    expect(s.monitor.list()).toHaveLength(1);

    s.screens["%1"] = pane("working-long.txt");
    await s.monitor.tick();
    expect(payloads(s.events).at(-1)).toMatchObject({ verb: "Spelunking", tokens: 12345 });

    s.screens["%1"] = pane("done-brewed.txt");
    s.setStatus("thr_a", "idle");
    expect(s.monitor.polling).toBe(0);
    await Bun.sleep(20);
    expect(payloads(s.events).at(-1)).toMatchObject({ state: "done", verb: "Brewed", elapsedSec: 36 });
    const n = s.captures();
    await s.monitor.tick();
    expect(s.captures()).toBe(n); // idle: no polling

    // Next turn: the old done line is cleared at once.
    s.screens["%1"] = pane("idle.txt");
    s.setStatus("thr_a", "working");
    expect(payloads(s.events).at(-1)).toBeNull();
    expect(s.monitor.get("thr_a")).toBeUndefined();
    await s.monitor.stop();
  });

  test("handed over to another agent: nothing is left of Claude's line, and its window is not read any more", async () => {
    const s = setup({ "%1": pane("working-ideating.txt") });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    await waitUntil(() => s.monitor.get("thr_a") !== undefined);
    s.monitor.handedOver("thr_a");
    s.store.updateThread("thr_a", { agent: "codex" });
    s.setStatus("thr_a", "idle");
    expect(payloads(s.events).at(-1)).toBeNull();
    const before = s.captures();
    await s.monitor.tick();
    await Bun.sleep(30);
    expect([s.captures(), s.monitor.polling, s.monitor.list()]).toEqual([before, 0, []]);
    await s.monitor.stop();
  });

  test("an agent that says what it does: its screen is not read, and clients hear what changed", async () => {
    const s = setup({ "%1": pane("working-ideating.txt") });
    s.store.updateThread("thr_a", { agent: "codex" });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    expect(s.captures()).toBe(0);
    const line = { state: "working" as const, glyph: "•", verb: "Working", startedAt: 5, text: "Working… (1s)" };
    s.monitor.report("thr_a", { ...line, elapsedSec: 1 });
    s.monitor.report("thr_a", { ...line, elapsedSec: 2 }); // clients count themselves
    s.monitor.report("thr_a", { ...line, elapsedSec: 2, tokens: 40 });
    s.setStatus("thr_a", "idle");
    s.monitor.report("thr_a", { state: "done", glyph: "•", verb: "Worked", elapsedSec: 3, text: "Worked for 3s" });
    await Bun.sleep(20);
    expect(s.captures()).toBe(0);
    expect(payloads(s.events).map((a) => [a?.verb, a?.tokens])).toEqual([
      ["Working", undefined],
      ["Working", 40],
      ["Worked", undefined],
    ]);
    expect(s.monitor.list()).toHaveLength(1);
    s.setStatus("thr_a", "exited");
    expect(payloads(s.events).at(-1)).toBeNull();
    expect(s.monitor.list()).toEqual([]);
    await s.monitor.stop();
  });

  test("time passing is not news: clients count from startedAt, snapshots stay current", async () => {
    const line = (sec: number, tokens: number) =>
      `✶ Ideating… (${sec}s · ↓ ${tokens} tokens · esc to interrupt)\n\n${"─".repeat(40)}\n❯ `;
    const s = setup({ "%1": line(17, 100) });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    const startedAt = payloads(s.events)[0]?.startedAt as number;
    for (let sec = 18; sec < 30; sec++) {
      s.clock.advance(1000);
      s.screens["%1"] = line(sec, 100);
      await s.monitor.tick();
    }
    expect(s.events).toHaveLength(1);
    expect(s.monitor.list()).toMatchObject([{ elapsedSec: 29, startedAt, text: expect.stringContaining("29s") }]);
    // More tokens, or a clock that does not fit the start clients count from (the Mac slept): published.
    s.screens["%1"] = line(30, 200);
    s.clock.advance(1000);
    await s.monitor.tick();
    expect(payloads(s.events)).toMatchObject([{ elapsedSec: 17 }, { tokens: 200, startedAt, elapsedSec: 30 }]);
    s.screens["%1"] = line(31, 200);
    s.clock.advance(60_000);
    await s.monitor.tick();
    expect(payloads(s.events).at(-1)).toMatchObject({ elapsedSec: 31, startedAt: s.clock.now() - 31_000 });
    expect(s.events).toHaveLength(3);
    await s.monitor.stop();
  });

  test("a stale spinner is cleared when no done line shows up; exit clears at once", async () => {
    const s = setup({ "%1": pane("working-ideating.txt") });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    s.screens["%1"] = pane("idle.txt");
    s.setStatus("thr_a", "idle");
    await Bun.sleep(20);
    expect(payloads(s.events).at(-1)).toBeNull();

    s.screens["%1"] = pane("working-ideating.txt");
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    s.setStatus("thr_a", "exited");
    expect(payloads(s.events).at(-1)).toBeNull();
    await s.monitor.stop();
  });

  test("several working threads: one batched capture per tick; a failing batch falls back per pane", async () => {
    const s = setup({ "%1": pane("working-ideating.txt"), "%2": pane("working-long.txt") });
    const batches: string[][] = [];
    let fail = false;
    const monitor = new ActivityMonitor({
      store: (s.monitor as unknown as { deps: { store: never } }).deps.store,
      bus: (s.monitor as unknown as { deps: { bus: never } }).deps.bus,
      clock: s.clock,
      intervalMs: 0,
      tmux: {
        capturePane: async (id: string) => s.screens[id] as string,
        capturePanes: async (ids: readonly string[]) => {
          batches.push([...ids]);
          if (fail) throw new Error("pane gone");
          return new Map(ids.map((id) => [id, s.screens[id] as string] as const));
        },
      },
    });
    monitor.start();
    s.setStatus("thr_a", "working");
    s.setStatus("thr_b", "working");
    await monitor.tick();
    expect(batches.at(-1)).toEqual(["%1", "%2"]);
    expect(monitor.get("thr_a")?.verb).toBe("Ideating");
    expect(monitor.get("thr_b")?.verb).toBe("Spelunking");
    fail = true;
    s.screens["%2"] = pane("working-ansi.txt");
    await monitor.tick();
    expect(monitor.get("thr_b")?.verb).toBe("Brewing");
    await monitor.stop();
  });

  test("threads already working at start are polled; a missing pane is skipped", async () => {
    const s = setup({});
    s.setStatus("thr_b", "working");
    s.monitor.start();
    expect(s.monitor.polling).toBe(1);
    await s.monitor.tick();
    expect(s.events).toHaveLength(0);
    await s.monitor.stop();
  });
});

test("showsTurnEnd: only as the last thing above the input box", () => {
  const box = ["─".repeat(40), "❯ ", "─".repeat(40)];
  const effort = `${" ".repeat(60)}◐ medium · /effort`;
  const said = "∷ Interrupted · What should Claude do instead?";
  expect(showsTurnEnd(["⏺ Reply", said, effort, ...box].join("\n"))).toBe(true);
  expect(showsTurnEnd([`  ⎿  ${said.slice(2)}`, "", ...box].join("\n"))).toBe(true);
  expect(showsTurnEnd([said, "❯ second", "⏺ Reply 2", ...box].join("\n"))).toBe(false);
  expect(showsTurnEnd("no box")).toBe(false);
  // A narrow pane wraps it; the box's border may carry the session's name.
  const named = `${"─".repeat(20)} Fix the login ─`;
  const wrapped = ["∷ Interrupted · What should Claude do", "  instead?", named, ...box.slice(1)];
  expect(showsTurnEnd(wrapped.join("\n"))).toBe(true);
  expect(showsTurnEnd(["✻ Brewed for 3s · done 10:00 AM", ...box].join("\n"))).toBe(true);
  expect(showsTurnEnd(["✻ Brewed for 3s · done 10:00 AM", "❯ second", "⏺ Reply 2", ...box].join("\n"))).toBe(false);
});

test("the working line of a narrow pane wraps", () => {
  const box = ["─".repeat(30), "❯ ", "─".repeat(30)];
  expect(parseActivity(["✶ Pouncing… (12s · ↓", "  1.5k tokens)", ...box].join("\n"))).toMatchObject({
    state: "working",
    elapsedSec: 12,
    tokens: 1500,
  });
});

describe("turns that end without a hook", () => {
  const RULE = "─".repeat(40);
  const at = (above: string[], text = "", footer = "") => [...above, RULE, `❯ ${text}`, RULE, `  ${footer}`].join("\n");
  const partial = { threadId: "thr_a", sessionId: "s", messageId: "m", part: 0, text: "Hi", final: false };

  test("Esc before any output: at the prompt with nothing written is over, also with the prompt back in the box", async () => {
    const s = setup({ "%1": at(["❯ hello", "✶ Ideating… (1s)"], "", "esc to interrupt") });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    await s.monitor.tick();
    expect(s.over).toEqual([]);
    s.screens["%1"] = at([], "hello");
    await s.monitor.tick();
    expect(s.over).toEqual(["thr_a"]);
    await s.monitor.stop();
  });

  test("a draft typed while text streams is no end; an empty prompt that stands still is", async () => {
    const s = setup({ "%1": at(["⏺ Reply line 1."], "my draft") });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    s.bus.publish("transcript.partial", partial, "thr_a");
    s.over.length = 0;
    await s.monitor.tick();
    await s.monitor.tick();
    expect(s.over).toEqual([]);
    s.screens["%1"] = at(["⏺ Reply line 1."]);
    await s.monitor.tick();
    expect(s.over).toEqual([]);
    s.screens["%1"] = at(["⏺ Reply line 1.", "  Line 2."]);
    await s.monitor.tick();
    expect(s.over).toEqual([]);
    await s.monitor.tick();
    expect(s.over).toEqual(["thr_a"]);
    await s.monitor.stop();
  });

  test("one of its agents on screen: a prompt that stands still there is no end of the turn", async () => {
    const list = (main: string, agent: string) => `\n  ${main} main\n  ${agent} general-purpose  Fix the tests`;
    const s = setup({ "%1": at(["⏺ Done."]) + list("◯", "⏺") });
    s.monitor.start();
    s.setStatus("thr_a", "working");
    for (let i = 0; i < 3; i++) await s.monitor.tick();
    expect(s.over).toEqual([]);
    s.screens["%1"] = at(["⏺ Done."]) + list("⏺", "◯");
    await s.monitor.tick();
    expect(s.over).toEqual(["thr_a"]);
    await s.monitor.stop();
  });
});
