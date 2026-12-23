/**
 * PtyBridge + PtyWsHandler against a real tmux server on a private socket (`ccx-test-<pid>-pty`), with
 * `tmux attach` running in a Bun PTY (D31) through grouped view sessions (D32). Fake TUI, never claude.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PtyServerMessage } from "@ccx/protocol";
import type { ServerWebSocket } from "bun";
import { CcxError } from "../errors";
import { slowWsClient, tempDir } from "../testing";
import { wrapLaunchCommand } from "../threads/launch";
import { type CliTmuxServer, createTmuxServer } from "../tmux/server";
import { killTestServer, privateSocket, tmuxRaw, waitUntil, writeFakeTui } from "../tmux/testkit";
import { TmuxPtyBridge } from "./bridge";
import { ttyFlow } from "./pacing";
import { HOLD_BYTES, type PtyWsData, PtyWsHandler, parsePtyClientMessage, parsePtySize, ptyUpgradeData } from "./ws";

setDefaultTimeout(30_000);

const socket = privateSocket("pty");
let tmux: CliTmuxServer;
let fake: { bin: string; dir: string };
let cwd: string;
const opened: string[] = [];

function launches(threadId: string): number {
  const file = join(fake.dir, `${threadId}.json`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

function bridge(): TmuxPtyBridge {
  return new TmuxPtyBridge({
    tmux,
    resolveWindow: (id) => {
      if (!id.startsWith("thr_")) throw new CcxError("not_found", `thread ${id} not found`);
      return id;
    },
    onOpen: async (id) => {
      opened.push(id);
    },
  });
}

beforeAll(async () => {
  fake = writeFakeTui();
  cwd = tempDir("pty-");
  tmux = createTmuxServer({ socket, sessionName: "ccx" });
  await tmux.configureServer({ paneDiedCommand: "" });
  for (const id of ["thr_p1", "thr_p2", "thr_p3"]) {
    const env = { CCX_THREAD_ID: id };
    await tmux.newLazyWindow({
      name: id,
      cwd,
      launch: {
        cwd,
        env: {},
        cmd: wrapLaunchCommand({ claudeBin: fake.bin, daemonUrl: "", home: "" }, env, [fake.bin]),
      },
    });
  }
});

afterAll(() => killTestServer(socket));

describe("TmuxPtyBridge (D31, D32)", () => {
  test("attach, output, input, resize, tab switch, close", async () => {
    const b = bridge();
    const chunks: Uint8Array[] = [];
    const text = () => Buffer.concat(chunks).toString("utf8");
    const session = await b.open("thr_p1", { cols: 100, rows: 30 }, (c) => chunks.push(c));
    expect(session.viewSession).toMatch(/^ccx-view-pty-[0-9a-f]{12}$/);
    expect(opened).toContain("thr_p1");

    // Attaching released the lazy window exactly once (hook), and destroy-unattached is on only now.
    await waitUntil(() => launches("thr_p1") === 1);
    expect(tmuxRaw(socket, "show-options", "-t", `=${session.viewSession}:`, "destroy-unattached")).toBe(
      "destroy-unattached on",
    );
    await waitUntil(() => text().includes("fake-tui started"));

    session.write("typed-in-pty\r");
    await waitUntil(() => text().includes("fake-tui got: typed-in-pty"));

    session.resize({ cols: 90, rows: 20 });
    await waitUntil(
      () =>
        tmuxRaw(socket, "list-clients", "-t", `=${session.viewSession}`, "-F", "#{client_width}x#{client_height}") ===
        "90x20",
    );

    await session.select("thr_p2");
    expect(session.threadId).toBe("thr_p2");
    await waitUntil(() => launches("thr_p2") === 1);
    expect(tmuxRaw(socket, "display-message", "-p", "-t", `=${session.viewSession}:`, "#{window_name}")).toBe("thr_p2");
    // The base session's current window did not move (the user's own `tmux attach -t ccx` is unaffected).
    expect(tmuxRaw(socket, "display-message", "-p", "-t", "=ccx:", "#{window_name}")).toBe("_ccx");

    await session.close();
    await session.close(); // idempotent
    expect(await session.exited).not.toBeUndefined();
    expect(await tmux.listViews()).not.toContain(session.viewSession);
    expect(b.size).toBe(0);
    expect(launches("thr_p1")).toBe(1);
    expect(await tmux.hasWindow("thr_p1")).toBe(true); // claude keeps running
  });

  test("two panes on different threads at once; closeAll cleans up", async () => {
    const b = bridge();
    const a = await b.open("thr_p1", { cols: 80, rows: 24 }, () => {});
    const c = await b.open("thr_p2", { cols: 70, rows: 20 }, () => {});
    const views = await tmux.listViews();
    expect(views).toContain(a.viewSession);
    expect(views).toContain(c.viewSession);
    await b.closeAll();
    expect(await tmux.listViews()).toEqual([]);
  });

  test("`open=false` attaches without opening the thread: what ended is not started again", async () => {
    const b = bridge();
    const before = opened.length;
    const session = await b.open("thr_p1", { cols: 80, rows: 24 }, () => {}, { noOpen: true });
    expect(opened.length).toBe(before);
    expect(session.threadId).toBe("thr_p1");
    await session.close();
    const again = await b.open("thr_p1", { cols: 80, rows: 24 }, () => {});
    expect(opened.length).toBe(before + 1);
    await again.close();
  });

  test("unknown thread / window → not_found, nothing left behind", async () => {
    const b = bridge();
    await expect(b.open("nope", { cols: 80, rows: 24 }, () => {})).rejects.toMatchObject({ code: "not_found" });
    await expect(b.open("thr_absent", { cols: 80, rows: 24 }, () => {})).rejects.toMatchObject({ code: "not_found" });
    expect(await tmux.listViews()).toEqual([]);
  });

  test("detach from inside the terminal (prefix + d) ends the session and its view", async () => {
    const b = bridge();
    const s = await b.open("thr_p1", { cols: 80, rows: 24 }, () => {});
    s.write("\x02d");
    expect(await Promise.race([s.exited, Bun.sleep(5000).then(() => "timeout")])).not.toBe("timeout");
    await waitUntil(async () => !(await tmux.listViews()).includes(s.viewSession));
    await waitUntil(() => b.size === 0);
  });
});

describe("output pacing (QA 2026-12-15 P1)", () => {
  test("a flood suspends the client tty frame by frame, arrives in few frames and ends on the final screen", async () => {
    tmuxRaw(
      socket,
      "new-window",
      "-d",
      "-t",
      "=ccx:",
      "-n",
      "thr_flood",
      "sh -c 'sleep 1; seq 400000; echo FLOOD-DONE; sleep 600'",
    );
    const ttys: string[] = [];
    let stops = 0;
    let resumes = 0;
    const b = new TmuxPtyBridge({
      tmux,
      resolveWindow: (id) => id,
      ttyFlow: (path) => {
        ttys.push(path);
        const real = ttyFlow(path);
        return {
          stop: () => {
            stops++;
            real?.stop();
          },
          resume: () => {
            resumes++;
            real?.resume();
          },
          close: () => real?.close(),
        };
      },
    });
    const frames: Uint8Array[] = [];
    const session = await b.open("thr_flood", { cols: 80, rows: 24 }, (c) => frames.push(c));
    const text = () => Buffer.concat(frames).toString("utf8");
    await waitUntil(() => text().includes("FLOOD-DONE"), 20_000);
    expect(ttys).toHaveLength(1);
    expect(ttys[0]).toMatch(/^\/dev\/(tty|pts\/)/); // macOS ttys…, Linux pts/…
    expect(stops).toBeGreaterThan(0);
    // Every suspension was lifted (the screen kept updating to the end).
    await waitUntil(() => resumes >= stops);
    const bytes = frames.reduce((n, f) => n + f.length, 0);
    expect(bytes / frames.length).toBeGreaterThan(100); // joined, not ~10-byte pieces
    await session.close();
    tmuxRaw(socket, "kill-window", "-t", "=ccx:=thr_flood");
  });
});

// Needs tcflow (pacing.ts): elsewhere a slow client is only cut off at the backpressure limit.
describe.skipIf(process.platform !== "darwin")("slow clients", () => {
  test("output waits in tmux, not in the socket: another client is not held, and the slow one ends on the final screen", async () => {
    // Full-width lines that all differ: every redraw is a whole screen. Until told to stop.
    const stop = join(cwd, "stop-flood");
    const program = `$| = 1; print $i++, chr(97 + $i % 26) x 180, "\\n" until !($i % 1000) && -e "${stop}"; print "SLOW-DONE\\n"; sleep 600`;
    writeFileSync(join(cwd, "flood.pl"), program);
    tmuxRaw(socket, "new-window", "-d", "-t", "=ccx:", "-n", "thr_slow", `perl ${join(cwd, "flood.pl")}`);
    const ws = new PtyWsHandler(new TmuxPtyBridge({ tmux, resolveWindow: (id) => id }));
    const sockets: ServerWebSocket<PtyWsData>[] = [];
    const server = Bun.serve<PtyWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: ptyUpgradeData("thr_slow", new URL(req.url)) })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        ...ws.handler,
        open(s) {
          sockets.push(s);
          ws.open(s);
        },
      },
    });
    try {
      const port = server.port as number;
      const slow = await slowWsClient(port, "/?cols=200&rows=60");
      await waitUntil(() => sockets[0]?.data.session);
      const fast = await slowWsClient(port, "/?cols=200&rows=60");
      await waitUntil(() => sockets[1]?.data.session);
      const text = (c: typeof slow) =>
        Buffer.concat(c.frames.filter((f) => !f.text).map((f) => f.data)).toString("utf8");
      slow.pause();
      await waitUntil(() => sockets[0]?.data.held, 20_000);
      let most = 0;
      const until = Date.now() + 1000;
      await waitUntil(() => {
        most = Math.max(most, sockets[0]?.getBufferedAmount() ?? 0);
        return Date.now() > until;
      });
      const before = text(fast).length;
      await waitUntil(() => text(fast).length > before + 64 * 1024);
      writeFileSync(stop, "");
      await waitUntil(() => text(fast).includes("SLOW-DONE"), 10_000);
      expect(most).toBeGreaterThan(HOLD_BYTES);
      expect(most).toBeLessThan(HOLD_BYTES * 4);
      expect(sockets[1]?.data.held ?? false).toBe(false);
      expect(text(slow)).not.toContain("SLOW-DONE");
      slow.resume();
      await waitUntil(() => text(slow).includes("SLOW-DONE"));
      expect(sockets[0]?.data.held).toBe(false);

      // Gone while it is behind: nothing stays behind.
      slow.socket.destroy();
      fast.socket.destroy();
      await waitUntil(async () => (await tmux.listViews()).length === 0);
    } finally {
      await ws.closeAll();
      server.stop(true);
      tmuxRaw(socket, "kill-window", "-t", "=ccx:=thr_slow");
    }
  });
});

describe("PTY WS protocol", () => {
  test("query and control message parsing", () => {
    expect(parsePtySize(new URL("http://x/?cols=120&rows=40"))).toEqual({ cols: 120, rows: 40 });
    expect(parsePtySize(new URL("http://x/"))).toEqual({ cols: 80, rows: 24 });
    expect(() => parsePtySize(new URL("http://x/?cols=0"))).toThrow(CcxError);
    expect(() => parsePtySize(new URL("http://x/?rows=1e3"))).toThrow(CcxError);
    expect(ptyUpgradeData("thr_x", new URL("http://x/?cols=10"))).toEqual({
      kind: "pty",
      threadId: "thr_x",
      size: { cols: 10, rows: 24 },
      role: "primary",
    });
    expect(ptyUpgradeData("thr_x", new URL("http://x/"), "viewer").role).toBe("viewer");
    expect(ptyUpgradeData("thr_x", new URL("http://x/?lineScroll=true")).lineScroll).toBe(true);
    expect(ptyUpgradeData("thr_x", new URL("http://x/?open=false")).noOpen).toBe(true);
    expect(ptyUpgradeData("thr_x", new URL("http://x/?open=true")).noOpen).toBeUndefined();
    expect(ptyUpgradeData("thr_x", new URL("http://x/?role=primary"), "viewer").role).toBe("primary");
    expect(() => ptyUpgradeData("thr_x", new URL("http://x/?role=boss"))).toThrow(CcxError);
    expect(parsePtyClientMessage('{"type":"resize","cols":10,"rows":5}')).toEqual({
      type: "resize",
      cols: 10,
      rows: 5,
    });
    expect(parsePtyClientMessage('{"type":"select","threadId":"thr_a"}')).toEqual({
      type: "select",
      threadId: "thr_a",
    });
    for (const bad of [
      "nope",
      "[]",
      '{"type":"resize","cols":0,"rows":5}',
      '{"type":"resize","cols":10}',
      '{"type":"select","threadId":"a b"}',
      '{"type":"select","threadId":"thr_a","x":1}',
      '{"type":"kill"}',
    ]) {
      expect(parsePtyClientMessage(bad)).toBeUndefined();
    }
  });

  test("end to end over a real WebSocket: ready, bytes both ways, resize, select, close", async () => {
    const b = bridge();
    const ws = new PtyWsHandler(b);
    const server = Bun.serve<PtyWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const threadId = url.pathname.split("/")[3] as string;
        if (srv.upgrade(req, { data: ptyUpgradeData(threadId, url) })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: ws.handler,
    });
    try {
      const client = new WebSocket(`ws://127.0.0.1:${server.port}/v1/threads/thr_p1/pty?cols=100&rows=30`);
      client.binaryType = "arraybuffer";
      const control: PtyServerMessage[] = [];
      let bytes = "";
      client.onmessage = (e) => {
        if (typeof e.data === "string") control.push(JSON.parse(e.data));
        else bytes += Buffer.from(e.data as ArrayBuffer).toString("utf8");
      };
      await waitUntil(() => control.find((m) => m.type === "ready"));
      const ready = control.find((m) => m.type === "ready") as PtyServerMessage;
      expect(ready.threadId).toBe("thr_p1");
      const view = ready.viewSession as string;

      client.send(new TextEncoder().encode("over-ws\r"));
      await waitUntil(() => bytes.includes("fake-tui got: over-ws"));
      client.send(JSON.stringify({ type: "resize", cols: 60, rows: 15 }));
      await waitUntil(
        () => tmuxRaw(socket, "list-clients", "-t", `=${view}`, "-F", "#{client_width}x#{client_height}") === "60x15",
      );
      client.send(JSON.stringify({ type: "select", threadId: "thr_p2" }));
      await waitUntil(() => control.find((m) => m.type === "selected"));
      client.send(JSON.stringify({ type: "select", threadId: "thr_absent" }));
      client.send("garbage");
      await waitUntil(() => control.filter((m) => m.type === "error").length >= 2);

      client.close();
      await waitUntil(async () => !(await tmux.listViews()).includes(view));
      expect(ws.connections).toBe(0);

      // Unknown thread: error frame, then the socket closes.
      const bad = new WebSocket(`ws://127.0.0.1:${server.port}/v1/threads/nope/pty`);
      const msgs: PtyServerMessage[] = [];
      let closed = false;
      bad.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
      bad.onclose = () => {
        closed = true;
      };
      await waitUntil(() => closed);
      expect(msgs[0]).toMatchObject({ type: "error" });
    } finally {
      await ws.closeAll();
      server.stop(true);
    }
  });

  test("a viewer (phone) never shrinks the primary's (Mac's) window; size control can be handed over and back", async () => {
    const b = bridge();
    const ws = new PtyWsHandler(b);
    const server = Bun.serve<PtyWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const threadId = url.pathname.split("/")[3] as string;
        if (srv.upgrade(req, { data: ptyUpgradeData(threadId, url) })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: ws.handler,
    });
    const windowSize = () =>
      tmuxRaw(socket, "display-message", "-p", "-t", "=ccx:=thr_p2", "#{window_width}x#{window_height}");
    const connect = async (query: string) => {
      const c = new WebSocket(`ws://127.0.0.1:${server.port}/v1/threads/thr_p2/pty?${query}`);
      const control: PtyServerMessage[] = [];
      c.onmessage = (e) => {
        if (typeof e.data === "string") control.push(JSON.parse(e.data));
      };
      await waitUntil(() => control.find((m) => m.type === "ready"));
      return { c, control, ready: control.find((m) => m.type === "ready") as PtyServerMessage };
    };
    try {
      const mac = await connect("cols=119&rows=35");
      expect(mac.ready.role).toBe("primary");
      await waitUntil(() => windowSize() === "119x35");
      const phone = await connect("cols=45&rows=20&role=viewer");
      expect(phone.ready.role).toBe("viewer");
      phone.c.send(new TextEncoder().encode("x"));
      phone.c.send(JSON.stringify({ type: "resize", cols: 44, rows: 19 }));
      await Bun.sleep(300);
      expect(windowSize()).toBe("119x35");
      const state = ws.sizeControl("thr_p2");
      expect(state.controller?.clientId).toBe(mac.ready.clientId as string);
      expect(state.clients.map((c) => [c.role, c.cols, c.rows])).toEqual([
        ["primary", 119, 35],
        ["viewer", 44, 19],
      ]);

      const handed = await ws.giveSizeControl("thr_p2", phone.ready.clientId as string);
      expect(handed.controller?.clientId).toBe(phone.ready.clientId as string);
      await waitUntil(() => windowSize() === "44x19");
      await waitUntil(() => mac.control.find((m) => m.type === "role" && m.role === "viewer"));
      await waitUntil(() => phone.control.find((m) => m.type === "role" && m.role === "primary"));

      // Taken by hand, it is not lost to a Mac terminal that attaches later: that one can take over.
      const later = await connect("cols=100&rows=30");
      expect(later.ready.role).toBe("viewer");
      expect(windowSize()).toBe("44x19");
      expect(phone.control.filter((m) => m.type === "role")).toHaveLength(1);
      later.c.close();

      await ws.giveSizeControl("thr_p2", mac.ready.clientId as string);
      await waitUntil(() => windowSize() === "119x35");
      await expect(ws.giveSizeControl("thr_p2", "pty-nope")).rejects.toMatchObject({ code: "not_found" });
      mac.c.close();
      phone.c.close();
    } finally {
      await ws.closeAll();
      server.stop(true);
    }
  });

  test("a terminal ends with its window: what is typed there reaches no other one", async () => {
    await tmux.newWindow("thr_gone", cwd, {}, ["cat"]);
    let out = "";
    const session = await bridge().open("thr_gone", { cols: 60, rows: 20 }, (chunk) => {
      out += new TextDecoder().decode(chunk);
    });
    session.write("here\r");
    await waitUntil(() => out.includes("here"));
    expect(await tmux.killWindow("thr_gone")).toBe(true);
    await session.exited;
    expect(await tmux.listViews()).not.toContain(session.viewSession);
    // The next one shows the new window.
    await tmux.newWindow("thr_gone", cwd, {}, ["cat"]);
    await tmux.killWindow("thr_gone");
  });

  test("automatic size control: a phone alone sizes the window; a Mac that attaches takes over and hands it back", async () => {
    const ws = new PtyWsHandler(bridge());
    const server = Bun.serve<PtyWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const threadId = url.pathname.split("/")[3] as string;
        if (srv.upgrade(req, { data: ptyUpgradeData(threadId, url) })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: ws.handler,
    });
    const windowSize = () =>
      tmuxRaw(socket, "display-message", "-p", "-t", "=ccx:=thr_p3", "#{window_width}x#{window_height}");
    const connect = async (query: string) => {
      const c = new WebSocket(`ws://127.0.0.1:${server.port}/v1/threads/thr_p3/pty?${query}`);
      const control: PtyServerMessage[] = [];
      c.onmessage = (e) => {
        if (typeof e.data === "string") control.push(JSON.parse(e.data));
      };
      await waitUntil(() => control.find((m) => m.type === "ready"));
      return { c, control, ready: control.find((m) => m.type === "ready") as PtyServerMessage };
    };
    const roles = (control: PtyServerMessage[]) => control.filter((m) => m.type === "role").map((m) => m.role);
    try {
      // Phone only (a terminal made and used from the phone): it gets size control, the window takes its size.
      const phone = await connect("cols=47&rows=21&role=viewer");
      expect(phone.ready.role).toBe("primary");
      await waitUntil(() => windowSize() === "47x21");
      phone.c.send(JSON.stringify({ type: "resize", cols: 48, rows: 22 }));
      await waitUntil(() => windowSize() === "48x22");
      expect(ws.sizeControl("thr_p3").controller?.clientId).toBe(phone.ready.clientId as string);

      // The Mac attaches as primary: it takes size control back; the phone is told it is a viewer again.
      const mac = await connect("cols=121&rows=37");
      expect(mac.ready.role).toBe("primary");
      await waitUntil(() => roles(phone.control).includes("viewer"));
      await waitUntil(() => windowSize() === "121x37");
      expect(ws.sizeControl("thr_p3").clients.map((c) => c.role)).toEqual(["viewer", "primary"]);

      // The Mac leaves: the phone gets size control again.
      mac.c.close();
      await waitUntil(() => roles(phone.control).at(-1) === "primary");
      await waitUntil(() => windowSize() === "48x22");
      expect(roles(phone.control)).toEqual(["viewer", "primary"]);
      phone.c.close();
    } finally {
      await ws.closeAll();
      server.stop(true);
    }
  });
});
