/**
 * Typing while scrolled back (QA 2026-12-15: "the first typed character was dropped"). A real `tmux attach` in a
 * Bun PTY (the app's path, PtyBridge) on a private socket configured by configureServer: the wheel puts the pane in
 * copy mode, and the next key must leave it AND reach the program, while mouse selection, wheel scrolling and focus
 * reports keep the scrolled-back view. The program is a raw-mode recorder (every byte it reads goes to a file).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PtySession } from "../interfaces";
import { tempDir } from "../testing";
import { type CliTmuxServer, COPY_MODE_ANY, COPY_MODE_TABLES, createTmuxServer, FOCUS_OPTION } from "../tmux/server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { TmuxPtyBridge } from "./bridge";

setDefaultTimeout(30_000);

const socket = privateSocket("copymode");
const WINDOW = "thr_copy";
const WHEEL_UP = "\x1b[<64;10;5M";
let tmux: CliTmuxServer;
let dir: string;
let paneId: string;
let session: PtySession;
let screen = "";

// tmux 3.8 (Homebrew's current one; the project is tested on 3.6) drops the key after focus reports in copy mode.
// Known and not yet fixed: the test below stays, skipped there, so the rest of the suite guards 3.8.
const tmuxVersion = Number(/(\d+\.\d+)/.exec(Bun.spawnSync(["tmux", "-V"]).stdout.toString())?.[1] ?? "0");
const received = () => (existsSync(join(dir, "got")) ? readFileSync(join(dir, "got"), "latin1") : "");
const inMode = async () => (await tmux.panePosition(paneId)).inMode;

/** Scroll back with the wheel, as the app's terminal view does (SGR mouse report). */
async function scrollBack(): Promise<void> {
  session.write(WHEEL_UP);
  session.write(WHEEL_UP);
  await waitUntil(async () => (await tmux.panePosition(paneId)).offset > 0);
}

/** Bytes the program got from now on, once `want` arrived. */
async function expectTyped(input: string, want: string): Promise<void> {
  const before = received();
  session.write(input);
  await waitUntil(() => received().slice(before.length) === want || undefined, 3000).catch(() => undefined);
  expect(received().slice(before.length)).toBe(want);
}

beforeAll(async () => {
  dir = tempDir("copy-mode-");
  const bin = join(dir, "recorder");
  writeFileSync(bin, `#!/bin/sh\nseq 1 300\nstty raw -echo\nprintf 'recorder ready\\r\\n'\nexec cat > "${dir}/got"\n`);
  chmodSync(bin, 0o755);
  tmux = createTmuxServer({ socket, sessionName: "ccx" });
  await tmux.configureServer({ paneDiedCommand: "" });
  await tmux.newWindow(WINDOW, dir, {}, [bin]);
  paneId = (await tmux.paneRef(WINDOW))?.paneId as string;
  const bridge = new TmuxPtyBridge({ tmux, resolveWindow: (id) => id });
  session = await bridge.open(WINDOW, { cols: 80, rows: 24 }, (chunk) => {
    screen += Buffer.from(chunk).toString("latin1");
  });
  await waitUntil(() => tmux.capturePane(paneId).then((s) => s.includes("recorder ready")));
});

afterAll(async () => {
  await session?.close();
  killTestServer(socket);
});

describe("copy mode tables (configureServer)", () => {
  test("both tables: Any cancels and re-sends unless it is a mouse event; only the mouse bindings stay", () => {
    for (const table of COPY_MODE_TABLES) {
      const keys = tmuxRaw(socket, "list-keys", "-T", table)
        .split("\n")
        .map((line) => line.split(/\s+/)[3]);
      expect(keys.sort()).toEqual(
        [
          "Any",
          "DoubleClick1Pane",
          "MouseDown1Pane",
          "MouseDrag1Pane",
          "MouseDragEnd1Pane",
          "TripleClick1Pane",
          "WheelDownPane",
          "WheelUpPane",
        ].sort(),
      );
      expect(tmuxRaw(socket, "list-keys", "-T", table, "Any")).toContain(`send-keys -X cancel ; send-keys`);
      expect(COPY_MODE_ANY[2]).toContain("mouse_pane");
    }
    const hooks = tmuxRaw(socket, "show-hooks", "-g");
    expect(hooks).toContain(`client-focus-out[0] set-option ${FOCUS_OPTION} 1`);
    expect(hooks).toContain(`client-focus-in[0] if-shell -F "#{?pane_in_mode,0,1}" "set-option -u ${FOCUS_OPTION}"`);
  });

  test("idempotent: a second configureServer (daemon restart, same tmux server) leaves the same tables", async () => {
    const before = COPY_MODE_TABLES.map((t) => tmuxRaw(socket, "list-keys", "-T", t));
    await tmux.configureServer({ paneDiedCommand: "" });
    expect(COPY_MODE_TABLES.map((t) => tmuxRaw(socket, "list-keys", "-T", t))).toEqual(before);
  });
});

describe("typing while scrolled back (real tmux client in a PTY)", () => {
  test("the first key after a wheel scroll leaves copy mode and reaches the program", async () => {
    await scrollBack();
    expect(await inMode()).toBe(true);
    await expectTyped("e", "e");
    expect(await inMode()).toBe(false);
    await expectTyped("cho smoke\r", "cho smoke\r");
  });

  test("every kind of key gets through: arrows, Enter, Backspace, Escape, C-c, q, UTF-8, Shift+Enter (CSI u)", async () => {
    const cases: [string, string][] = [
      ["\x1b[A", "\x1b[A"],
      ["\r", "\r"],
      ["\x7f", "\x7f"],
      ["\x1b", "\x1b"],
      ["\x03", "\x03"],
      ["q", "q"],
      ["é", "é"],
      [" ", " "],
    ];
    for (const [input, want] of cases) {
      await scrollBack();
      await expectTyped(input, Buffer.from(want, "utf8").toString("latin1"));
      expect(await inMode()).toBe(false);
    }
    await scrollBack();
    session.write("\x1b[13;2u");
    await waitUntil(async () => !(await inMode()));
  });

  test("a paste while scrolled back arrives whole", async () => {
    await scrollBack();
    await expectTyped("\x1b[200~pasted text\x1b[201~", "pasted text");
  });

  test("after Find (copy mode entered by the daemon, not the wheel) the key gets through too", async () => {
    await tmux.scrollPane(paneId, { kind: "offset", offset: 40 });
    expect(await inMode()).toBe(true);
    await expectTyped("x", "x");
    expect(await inMode()).toBe(false);
  });

  test("keys the daemon sends (sendKeysToPane, sendKeys) reach the program while scrolled back", async () => {
    await scrollBack();
    const before = received();
    await tmux.sendKeysToPane(paneId, ["Enter"]);
    await waitUntil(() => received().length > before.length);
    expect(received().slice(before.length)).toBe("\r");
    await scrollBack();
    await tmux.sendKeys(WINDOW, ["C-c"]);
    await waitUntil(() => received().endsWith("\x03"));
    expect(await inMode()).toBe(false);
  });

  test.skipIf(tmuxVersion >= 3.8)(
    "clicks, right clicks, motion and focus reports keep the scrolled-back view and send nothing",
    async () => {
      await scrollBack();
      const offset = (await tmux.panePosition(paneId)).offset;
      const before = received();
      for (const input of [
        "\x1b[<0;10;5M\x1b[<0;10;5m", // click
        "\x1b[<2;10;5M\x1b[<2;10;5m", // right click
        "\x1b[<35;12;6M", // motion
        "\x1b[O", // focus out (another app)
        "\x1b[I", // focus in (back to the terminal)
        "\x1b[O", // (one tmux read holding both reports is not covered: tmux sets the flag for both before either runs)
        "\x1b[I",
      ]) {
        session.write(input);
        await Bun.sleep(150);
        expect({ input, inMode: await inMode() }).toEqual({ input, inMode: true });
      }
      expect((await tmux.panePosition(paneId)).offset).toBe(offset);
      expect(received()).toBe(before);
      // Focused again (the FocusIn hook cleared the marker): the next key is a normal one.
      await waitUntil(
        () => tmuxRaw(socket, "show-options", "-qv", "-t", `=${session.viewSession}`, FOCUS_OPTION) === "",
      );
      await expectTyped("k", "k");
    },
  );

  test("the wheel scrolls history both ways; the position indicator is drawn", async () => {
    screen = "";
    await scrollBack();
    const up = (await tmux.panePosition(paneId)).offset;
    session.write(WHEEL_UP);
    await waitUntil(async () => (await tmux.panePosition(paneId)).offset === up + 5);
    session.write("\x1b[<65;10;5M");
    await waitUntil(async () => (await tmux.panePosition(paneId)).offset === up);
    await waitUntil(() => /\[\d+\/\d+\]/.test(screen));
    await expectTyped("\r", "\r");
  });
});

test("a middle click at the live screen pastes no tmux buffer", async () => {
  await tmux.scrollPane(paneId, { kind: "live" });
  tmuxRaw(socket, "set-buffer", "rm -rf selected");
  const before = received();
  session.write("\x1b[<1;10;5M\x1b[<1;10;5m");
  await Bun.sleep(300);
  expect(received()).toBe(before);
  await expectTyped("k", "k");
  expect(tmuxRaw(socket, "list-keys", "-T", "root", "MouseDown2Pane")).not.toContain("paste");
});

describe("line scroll (`?lineScroll=true`)", () => {
  test("one line per wheel report for the client that asked, five for the others", async () => {
    const bridge = new TmuxPtyBridge({ tmux, resolveWindow: (id) => id });
    const smooth = await bridge.open(WINDOW, { cols: 80, rows: 24 }, () => {}, { lineScroll: true });
    try {
      const offset = async () => (await tmux.panePosition(paneId)).offset;
      // The first report only enters copy mode.
      smooth.write(WHEEL_UP.repeat(4));
      await waitUntil(async () => (await offset()) === 3);
      session.write(WHEEL_UP);
      await waitUntil(async () => (await offset()) === 8);
      smooth.write("\x1b[<65;10;5M");
      await waitUntil(async () => (await offset()) === 7);
      session.write("\x1b[<65;10;5M".repeat(2));
      await waitUntil(async () => !(await inMode()));
    } finally {
      await smooth.close();
    }
  });
});

describe("the wheel over a program with the mouse on", () => {
  test("a line-scroll client's reports: all to one that asks for every movement, one in three to others", async () => {
    const bridge = new TmuxPtyBridge({ tmux, resolveWindow: (id) => id });
    const smooth = await bridge.open(WINDOW, { cols: 80, rows: 24 }, () => {}, { lineScroll: true });
    const mouse = (modes: string) => {
      const tty = tmuxRaw(socket, "display-message", "-p", "-t", paneId, "#{pane_tty}").trim();
      writeFileSync(tty, modes);
      return Bun.sleep(200);
    };
    const got = async (from: PtySession, report: string, times: number) => {
      const before = received().length;
      for (let i = 0; i < times; i++) {
        from.write(report);
        await Bun.sleep(10);
      }
      await Bun.sleep(300);
      return received().slice(before).split("<6").length - 1;
    };
    try {
      await mouse("\x1b[?1002h\x1b[?1006h");
      expect(await got(smooth, WHEEL_UP, 9)).toBe(3);
      expect(await got(smooth, "\x1b[<65;10;5M", 9)).toBe(3);
      expect(await got(session, WHEEL_UP, 9)).toBe(9);
      await mouse("\x1b[?1003h");
      expect(await got(smooth, WHEEL_UP, 9)).toBe(9);
      expect(await inMode()).toBe(false);
    } finally {
      await mouse("\x1b[?1003l\x1b[?1002l\x1b[?1006l");
      await smooth.close();
    }
  });
});

describe("mouse selection (real tmux client in a PTY)", () => {
  const DRAG = "\x1b[<0;1;5M\x1b[<32;4;5M\x1b[<32;8;5M\x1b[<0;8;5m";
  const CLICK = "\x1b[<0;30;9M\x1b[<0;30;9m";
  /** Texts copied to the client clipboard (OSC 52) since `screen` was last cleared. */
  const copied = () =>
    [...screen.matchAll(/\]52;[^;]*;([A-Za-z0-9+/=]*)/g)].map((m) => Buffer.from(m[1] as string, "base64").toString());
  const selected = () => tmuxRaw(socket, "display-message", "-p", "-t", paneId, "#{selection_present}").trim() === "1";
  const offset = async () => (await tmux.panePosition(paneId)).offset;
  /** The drag is over for tmux: copied, and pinned. */
  const pinned = () =>
    tmuxRaw(socket, "display-message", "-p", "-t", paneId, "#{selection_present}#{selection_active}").trim() === "10";

  beforeEach(async () => {
    session.write("\x1b[I");
    await tmux.scrollPane(paneId, { kind: "live" });
    // Not the previous gesture's second click.
    await Bun.sleep(400);
  });

  test("scrolled back: a drag copies, stays selected in the same view, and a click drops it", async () => {
    await scrollBack();
    const at = await offset();
    screen = "";
    session.write(DRAG);
    await waitUntil(() => copied().length > 0);
    expect(copied()[0]?.trim()).toMatch(/^\d+$/);
    await Bun.sleep(300);
    expect(selected()).toBe(true);
    expect(await offset()).toBe(at);
    session.write(CLICK);
    await waitUntil(() => !selected());
    expect(await offset()).toBe(at);
    await expectTyped("k", "k");
  });

  test("scrolling after a drag leaves the selection as it was", async () => {
    await scrollBack();
    session.write(DRAG);
    await waitUntil(pinned);
    const ends = () =>
      tmuxRaw(
        socket,
        ...["display-message", "-p", "-t", paneId],
        "#{selection_start_x},#{selection_start_y} #{selection_end_x},#{selection_end_y}",
      );
    const before = ends();
    const at = await offset();
    session.write(WHEEL_UP);
    await waitUntil(async () => (await offset()) > at);
    expect(ends()).toBe(before);
    await expectTyped("k", "k");
  });

  test("at the live screen: drag, double and triple click copy and stay; a click or a key returns to live", async () => {
    const twice = "\x1b[<0;2;5M\x1b[<0;2;5m".repeat(2);
    for (const gesture of [DRAG, twice, "\x1b[<0;2;5M\x1b[<0;2;5m".repeat(3)]) {
      screen = "";
      session.write(gesture);
      await waitUntil(() => copied().length > 0);
      expect(copied()[0]?.trim()).toMatch(/^\d+$/);
      await Bun.sleep(300);
      expect(selected()).toBe(true);
      session.write(CLICK);
      await waitUntil(async () => !(await inMode()));
      // Not the next gesture's second click.
      await Bun.sleep(400);
    }
    session.write(DRAG);
    await waitUntil(selected);
    await expectTyped("k", "k");
    expect(await inMode()).toBe(false);
  });

  test("leaving the terminal ends a selection at the live screen", async () => {
    await Bun.sleep(400);
    session.write(DRAG);
    await waitUntil(selected);
    await Bun.sleep(300);
    session.write("\x1b[O");
    await waitUntil(async () => !(await inMode()));
    session.write("\x1b[I");
    await Bun.sleep(300);
    await expectTyped("k", "k");
  });

  test("another client's leaving does not end it", async () => {
    const bridge = new TmuxPtyBridge({ tmux, resolveWindow: (id) => id });
    const other = await bridge.open(WINDOW, { cols: 80, rows: 24 }, () => {});
    try {
      other.write("\x1b[I");
      await Bun.sleep(400);
      session.write(DRAG);
      await waitUntil(selected);
      await Bun.sleep(300);
      other.write("\x1b[O");
      await Bun.sleep(300);
      expect(selected()).toBe(true);
      session.write("\x1b[O");
      await waitUntil(async () => !(await inMode()));
      session.write("\x1b[I");
      await Bun.sleep(300);
    } finally {
      await other.close();
    }
  });

  test.skipIf(tmuxVersion >= 3.8)("leaving the terminal keeps a selection in the history", async () => {
    await scrollBack();
    session.write(DRAG);
    await waitUntil(selected);
    await Bun.sleep(300);
    session.write("\x1b[O");
    await Bun.sleep(300);
    expect(selected()).toBe(true);
    session.write("\x1b[I");
    await Bun.sleep(300);
    await expectTyped("k", "k");
  });

  test("a click reported as a drag within one cell copies nothing: the clipboard is not emptied", async () => {
    const tremor = "\x1b[<0;9;9M\x1b[<32;9;9M\x1b[<0;9;9m";
    // Not the previous gesture's second click.
    await Bun.sleep(400);
    screen = "";
    session.write(tremor);
    await Bun.sleep(400);
    expect(await inMode()).toBe(false);
    await scrollBack();
    session.write(tremor);
    await Bun.sleep(400);
    expect(copied()).toEqual([]);
    await expectTyped("k", "k");
  });
});
