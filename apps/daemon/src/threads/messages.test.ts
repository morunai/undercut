import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, Thread, ThreadWaits, TranscriptMessage } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { InMemoryEventBus } from "../events/bus";
import { MemoryAuditLog } from "../permissions/audit";
import {
  ASKING_MS,
  HELD_LONG_MS,
  REPORT_BY_MS,
  REPORT_KEPT_MS,
  RETRY_SLOW_MS,
  SETTLE_MS,
  START_MS,
  ThreadMessages,
  type ThreadMessagesDeps,
} from "./messages";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ccx-messages-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "p",
    title: `Title ${id}`,
    kind: "task",
    tmuxWindow: id,
    status: "idle",
    sessionIds: [`s-${id}`],
    activeSessionId: `s-${id}`,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  };
}

function setup(limits: ThreadMessagesDeps["limits"] = {}) {
  const rows = new Map([thread("lead"), thread("a"), thread("b")].map((t) => [t.id, t]));
  const clock = new ManualClock(1_000_000);
  const audit = new MemoryAuditLog();
  const said = new Map<string, TranscriptMessage[]>();
  const agents = new Set<string>();
  const sent: { to: string; req: PromptRequest; opts?: { keepBox?: boolean } }[] = [];
  const refuse = new Set<string>();
  const tries: string[] = [];
  const bus = new InMemoryEventBus({ clock });
  const waits: ThreadWaits[] = [];
  bus.on("thread.waits", (e) => waits.push(e.payload));
  const make = () => {
    const m = new ThreadMessages({
      store: {
        getThread: (id: string) => rows.get(id),
        listAgents: (f: { sessionId?: string }) => (agents.has(f.sessionId ?? "") ? [{}] : []),
      } as unknown as ThreadMessagesDeps["store"],
      bus,
      threads: {
        sendPrompt: async (to, req, opts) => {
          tries.push(to);
          if (refuse.has(to)) throw new CcxError("conflict", "a dialog is open");
          sent.push({ to, req, ...(opts ? { opts } : {}) });
          return { ok: true, delivery: "submitted" };
        },
      },
      transcripts: {
        page: async ({ threadId }) => ({ threadId, sessionId: "s", messages: said.get(threadId) ?? [] }),
      },
      clock,
      home,
      audit,
      limits,
    });
    m.start();
    return m;
  };
  const status = (id: string, value: Thread["status"]) => {
    rows.set(id, { ...(rows.get(id) as Thread), status: value });
    bus.publish("thread.status", { threadId: id, status: value }, id);
  };
  const remove = (id: string) => {
    rows.delete(id);
    bus.publish("thread.deleted", { threadId: id }, id);
  };
  const say = (id: string, text: string) =>
    said.set(id, [{ kind: "assistant_text", uuid: "u", ts: clock.now(), text } as TranscriptMessage]);
  /** The turn is over, and stays so. */
  const settle = async (m: ThreadMessages) => {
    await m.tick();
    clock.advance(SETTLE_MS);
    await m.tick();
  };
  return { rows, clock, audit, bus, waits, agents, sent, refuse, tries, make, status, remove, say, settle };
}

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (err) => (err instanceof CcxError ? `${err.code}: ${err.message}` : String(err)),
  );

describe("ThreadMessages", () => {
  test("a message says who it is from, and the report comes once, when the thread stops", async () => {
    const { make, sent, status, say, settle, clock, audit } = setup();
    const m = make();
    await m.send("lead", "a", "/clear is not a command here", true);
    expect(sent[0]?.to).toBe("a");
    expect(sent[0]?.req.whileWorking).toBe("queue");
    expect(sent[0]?.req.text).toStartWith(
      'Message from Claude in the thread "Title lead" (id lead), not from the user:',
    );
    expect(audit.entries[0]).toMatchObject({ kind: "mcp.message", threadId: "lead", to: "a" });

    await settle(m);
    expect(sent).toHaveLength(1); // not begun yet
    status("a", "working");
    await settle(m);
    status("a", "needs_input");
    await settle(m);
    expect(sent).toHaveLength(1);
    clock.advance(1);
    say("a", "Both work. Which one do you want?");
    status("a", "idle");
    await m.tick();
    expect(sent).toHaveLength(1); // the next turn could follow
    await settle(m);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.to).toBe("lead");
    expect(sent[1]?.req.text).toContain("not from the user");
    expect(sent[1]?.req.text).toContain("Which one do you want?");
    await settle(m);
    status("a", "working");
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(2);
    m.stop();
  });

  test("agents still at work, and the next turn right after, hold the report", async () => {
    const { make, sent, status, settle, agents, clock } = setup();
    const m = make();
    m.expect("lead", "a");
    status("a", "working");
    agents.add("s-a");
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(0);
    agents.clear();
    await m.tick();
    status("a", "working");
    clock.advance(SETTLE_MS);
    status("a", "idle");
    await m.tick();
    expect(sent).toHaveLength(0);
    clock.advance(SETTLE_MS);
    await m.tick();
    // It has no text since: nothing old is passed off as the answer.
    expect(sent[0]?.req.text).toContain("said nothing since you asked");
    m.stop();
  });

  test("a report waits for a dialog and for a thread that is not running, and survives a restart", async () => {
    const { make, sent, status, settle, refuse, clock, say } = setup();
    const first = make();
    first.expect("lead", "a");
    status("a", "working");
    clock.advance(1);
    say("a", "done");
    first.stop();
    const m = make();
    status("a", "idle");
    status("lead", "exited");
    await settle(m);
    expect(sent).toHaveLength(0);
    status("lead", "idle");
    refuse.add("lead");
    await m.tick();
    refuse.clear();
    await m.tick(); // not at once again
    expect(sent).toHaveLength(0);
    clock.advance(10_000);
    await m.tick();
    expect(sent).toHaveLength(1);
    m.stop();
  });

  test("threads that stop at different times: one message, when none works any more", async () => {
    const { make, sent, status, settle, say, clock, rows } = setup();
    const m = make();
    for (const id of ["a", "b", "c"]) {
      rows.set(id, thread(id));
      m.expect("lead", id);
      status(id, "working");
    }
    clock.advance(1);
    for (const id of ["a", "b", "c"]) say(id, `result of ${id}`);
    status("b", "idle");
    await settle(m);
    clock.advance(60_000);
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(0);
    status("c", "exited");
    await settle(m);
    await settle(m);
    expect(sent).toHaveLength(1);
    const text = sent[0]?.req.text ?? "";
    expect(text).toStartWith("Report from Undercut, not from the user: 3 threads you asked have stopped.");
    for (const id of ["a", "b", "c"]) {
      expect(text).toContain(`## "Title ${id}" (id ${id})\n`);
      expect(text).toContain(`result of ${id}`);
    }
    expect(text).toContain("not running there any more (exited)");
    expect(text).not.toContain("Still working");
    m.stop();
  });

  test("a deleted thread and one that never began are told too", async () => {
    const { make, sent, settle, remove, clock } = setup();
    const m = make();
    m.expect("lead", "a");
    m.expect("lead", "b");
    remove("a");
    await settle(m);
    expect(sent).toHaveLength(0); // b may still begin
    clock.advance(START_MS);
    await settle(m);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.req.text).toContain('## "Title a" (id a)\nIt was deleted.');
    expect(sent[0]?.req.text).toContain("has not started to work");
    m.stop();
  });

  test("after ten minutes what is ready is sent; the others come later, again together", async () => {
    const { make, sent, status, settle, say, clock, rows } = setup();
    let m = make();
    for (const id of ["a", "b", "c"]) {
      rows.set(id, thread(id));
      m.expect("lead", id);
      status(id, "working");
    }
    clock.advance(1);
    say("a", "first");
    status("a", "idle");
    await settle(m);
    clock.advance(REPORT_BY_MS / 2);
    // The ten minutes go on over a restart.
    m.stop();
    m = make();
    await settle(m);
    clock.advance(REPORT_BY_MS / 2 - 3 * SETTLE_MS);
    await m.tick();
    expect(sent).toHaveLength(0);
    clock.advance(SETTLE_MS);
    await m.tick();
    expect(sent).toHaveLength(1);
    const early = sent[0]?.req.text ?? "";
    expect(early).toContain("first");
    expect(early).toContain('Still working: "Title b" (id b), "Title c" (id c).');
    expect(early).not.toContain('## "Title b');
    expect(m.list()[0]?.asked.map((a) => a.threadId)).toEqual(["b", "c"]);

    clock.advance(REPORT_BY_MS);
    status("b", "idle");
    await settle(m);
    expect(sent).toHaveLength(1);
    status("c", "idle");
    await settle(m);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.req.text).toContain("2 threads you asked have stopped");
    expect(sent[1]?.req.text).not.toContain("Title a");
    m.stop();
  });

  test("ten minutes after the first stopped also when it works again, or is asked again", async () => {
    const { make, sent, status, settle, clock } = setup();
    const m = make();
    for (const id of ["a", "b"]) {
      m.expect("lead", id);
      status(id, "working");
    }
    const at = clock.now();
    const took = [];
    // One of the two works at any time.
    for (let i = 0; i < 20; i++) {
      const [stops, works] = i % 2 === 0 ? ["a", "b"] : ["b", "a"];
      if (i === 3) m.expect("lead", "a");
      status(works, "working");
      status(stops, "idle");
      await settle(m);
      clock.advance(60_000 - SETTLE_MS);
      await m.tick();
      if (sent.length > took.length) took.push(clock.now() - at);
    }
    // Then the other one, as soon as it stops.
    expect(took).toEqual([REPORT_BY_MS, REPORT_BY_MS + 60_000]);
    expect(sent[0]?.req.text).toContain("Still working");
    m.stop();
  });

  test("a turn that came and went while the daemon was down is reported", async () => {
    const { make, rows, sent, settle, say, clock } = setup();
    const first = make();
    first.expect("lead", "a");
    first.stop();
    clock.advance(START_MS);
    say("a", "The totals are right.");
    expect(rows.get("a")?.status).toBe("idle");
    const m = make();
    await settle(m);
    expect(sent[0]?.req.text).toContain("The totals are right.");
    expect(sent[0]?.req.text).not.toContain("has not started");
    m.stop();
  });

  test("a thread that waits for the user holds nobody up, and reports when it stops", async () => {
    const { make, sent, status, settle, clock } = setup();
    const m = make();
    for (const id of ["a", "b"]) {
      m.expect("lead", id);
      status(id, "working");
    }
    status("b", "needs_input");
    clock.advance(REPORT_BY_MS);
    await settle(m);
    expect(sent).toHaveLength(0); // nothing is ready
    status("b", "working");
    status("a", "idle");
    await settle(m);
    status("b", "needs_input");
    await m.tick();
    expect(sent).toHaveLength(0); // the dialog could be gone in a moment
    await settle(m);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.req.text).toContain("a thread you asked has stopped");
    expect(sent[0]?.req.text).toContain('Waiting for the user\'s permission or answer: "Title b" (id b).');
    await settle(m);
    expect(sent).toHaveLength(1);
    status("b", "working");
    status("b", "idle");
    await settle(m);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.req.text).toContain('## "Title b" (id b)');
    m.stop();
  });

  test("an asker in the middle of its turn is probably still asking the others", async () => {
    const { make, sent, status, settle, clock } = setup();
    const m = make();
    status("lead", "working");
    m.expect("lead", "a");
    status("a", "working");
    status("a", "idle");
    clock.advance(ASKING_MS - SETTLE_MS - 1);
    await settle(m);
    expect(sent).toHaveLength(0);
    m.expect("lead", "b");
    status("b", "working");
    status("b", "idle");
    await settle(m);
    clock.advance(ASKING_MS - SETTLE_MS - 1);
    await m.tick();
    expect(sent).toHaveLength(0);
    clock.advance(1);
    await m.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.req.text).toContain("2 threads");
    // Its turn is over: nothing to wait for.
    m.expect("lead", "a");
    status("a", "working");
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(1);
    status("lead", "idle");
    await m.tick();
    expect(sent).toHaveLength(2);
    m.stop();
  });

  test("a report says how each thread ended, not all it said", async () => {
    const { make, sent, status, settle, say, rows, clock } = setup();
    const m = make();
    const ids = Array.from({ length: 20 }, (_, i) => `t${i}`);
    for (const id of ids) {
      rows.set(id, thread(id));
      m.expect("lead", id);
      status(id, "working");
    }
    clock.advance(1);
    for (const id of ids) say(id, `${"x".repeat(5000)} END ${id}.`);
    for (const id of ids) status(id, "idle");
    await settle(m);
    const text = sent.at(-1)?.req.text ?? "";
    for (const id of ids) expect(text).toContain(`END ${id}.`);
    expect(text.length).toBeLessThan(20 * 760 + 600);
    expect(text).toContain("read_threads has the whole");
    m.stop();
  });

  test("a report does not push away what the user is typing: it is held, and the apps know", async () => {
    const { make, sent, status, settle, say, refuse, clock, waits } = setup();
    const m = make();
    m.expect("lead", "a");
    status("a", "working");
    clock.advance(1);
    say("a", "Done.");
    status("a", "idle");
    refuse.add("lead");
    await settle(m);
    expect(sent).toHaveLength(0);
    expect(m.list()).toEqual([
      { threadId: "lead", asked: [{ threadId: "a", title: "Title a", state: "stopped" }], held: true },
    ]);
    expect(waits.at(-1)?.held).toBe(true);
    refuse.clear();
    clock.advance(3_000);
    await m.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toEqual({ keepBox: true });
    expect(m.list()).toEqual([]);
    m.stop();
  });

  test("a report held for long is tried less often", async () => {
    const { make, status, settle, say, refuse, clock, tries } = setup();
    const m = make();
    m.expect("lead", "a");
    status("a", "working");
    clock.advance(1);
    say("a", "Done.");
    status("a", "idle");
    refuse.add("lead");
    await settle(m);
    const during = async (ms: number) => {
      const before = tries.length;
      for (let t = 0; t < ms; t += 1_000) {
        clock.advance(1_000);
        await m.tick();
      }
      return tries.length - before;
    };
    expect(await during(HELD_LONG_MS)).toBeGreaterThan(15);
    await during(RETRY_SLOW_MS);
    expect(await during(10 * RETRY_SLOW_MS)).toBe(10);
    m.stop();
  });

  test("what the asker has read since the thread stopped is not reported again", async () => {
    const { make, sent, status, settle, say, clock } = setup();
    const m = make();
    m.expect("lead", "a");
    m.expect("lead", "b");
    status("a", "working");
    status("b", "working");
    m.wasRead("lead", "a"); // still at work: its end is news
    expect(m.list()[0]?.asked).toHaveLength(2);
    clock.advance(1);
    say("a", "A is done.");
    say("b", "B is done.");
    status("a", "idle");
    m.wasRead("b", "a"); // somebody else
    m.wasRead("lead", "a");
    status("b", "idle");
    await settle(m);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.req.text).toContain("B is done.");
    expect(sent[0]?.req.text).not.toContain("A is done.");
    m.stop();
  });

  test("apps are told what a thread waits for, when it changes", async () => {
    const { make, status, settle, rows, remove, waits, bus, refuse, clock } = setup();
    const m = make();
    const last = () => waits.at(-1)?.asked.map((a) => `${a.title}: ${a.state}`);
    m.expect("lead", "a");
    expect(waits).toEqual([{ threadId: "lead", asked: [{ threadId: "a", title: "Title a", state: "working" }] }]);
    expect(m.list()).toEqual(waits);
    m.expect("lead", "b");
    status("a", "working");
    await m.tick();
    expect(waits).toHaveLength(2); // nothing new in that
    status("b", "needs_input");
    expect(last()).toEqual(["Title a: working", "Title b: needs_user"]);
    status("a", "idle");
    expect(last()).toEqual(["Title a: stopped", "Title b: needs_user"]);
    const renamed = { ...(rows.get("b") as Thread), title: "Totals" };
    rows.set("b", renamed);
    bus.publish("thread.updated", { thread: renamed }, "b");
    expect(last()).toEqual(["Title a: stopped", "Totals: needs_user"]);
    remove("b");
    expect(last()).toEqual(["Title a: stopped", "Totals: stopped"]);
    await settle(m);
    expect(waits.at(-1)).toEqual({ threadId: "lead", asked: [] });
    expect(m.list()).toEqual([]);

    // Refused: it waits for nothing. And the asker itself can go.
    refuse.add("a");
    await refusal(m.send("lead", "a", "x", true));
    expect(waits.at(-1)?.asked).toEqual([]);
    m.expect("lead", "a");
    clock.advance(1);
    remove("lead");
    expect(waits.at(-1)).toEqual({ threadId: "lead", asked: [] });
    const count = waits.length;
    status("a", "working");
    await settle(m);
    expect(waits).toHaveLength(count);
    m.stop();
  });

  test("after a restart the apps are told again", () => {
    const { make, waits, status } = setup();
    const first = make();
    first.expect("lead", "a");
    status("a", "working");
    first.stop();
    const m = make();
    expect(waits).toHaveLength(2);
    expect(m.list()).toEqual([{ threadId: "lead", asked: [{ threadId: "a", title: "Title a", state: "working" }] }]);
    m.stop();
  });

  test("a report nobody can take is dropped", async () => {
    const { make, sent, status, settle, clock } = setup();
    const m = make();
    m.expect("lead", "a");
    status("a", "working");
    status("a", "idle");
    status("lead", "done");
    await settle(m);
    status("lead", "idle");
    await settle(m);
    m.expect("lead", "a");
    status("a", "working");
    clock.advance(REPORT_KEPT_MS);
    await m.tick();
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(0);
    m.stop();
  });

  test("a message that is refused asks for no report, and keeps the one asked for before", async () => {
    const { make, sent, status, settle, refuse, clock } = setup();
    const m = make();
    refuse.add("a");
    expect(await refusal(m.send("lead", "a", "x", true))).toContain("a dialog is open");
    refuse.clear();
    status("a", "working");
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(0);
    m.expect("lead", "a");
    status("a", "working");
    refuse.add("a");
    await refusal(m.send("lead", "a", "x", true));
    refuse.clear();
    clock.advance(1);
    status("a", "idle");
    await settle(m);
    expect(sent).toHaveLength(1);
    m.stop();
  });

  test("callers, sizes and caps", async () => {
    const { make, rows, clock, audit } = setup({ perPairPerHour: 2, globalPerHour: 3 });
    const m = make();
    rows.set("out", thread("out", { unmanaged: true }));
    expect(await refusal(m.send("nope", "a", "x", false))).toStartWith("forbidden");
    expect(await refusal(m.send("out", "a", "x", false))).toStartWith("forbidden");
    expect(await refusal(m.send("lead", "nope", "x", false))).toStartWith("not_found");
    expect(await refusal(m.send("lead", "lead", "x", false))).toStartWith("bad_request");
    expect(await refusal(m.send("lead", "a", " ", false))).toStartWith("bad_request");
    expect(await refusal(m.send("lead", "a", "ư".repeat(5000), false))).toStartWith("bad_request");
    await m.send("lead", "a", "1", false);
    await m.send("lead", "a", "2", false);
    expect(await refusal(m.send("lead", "a", "3", false))).toContain("2 messages per hour to one thread");
    await m.send("a", "lead", "3", false);
    expect(await refusal(m.send("lead", "b", "4", false))).toContain("3 messages between threads per hour");
    clock.advance(60 * 60 * 1000);
    expect(await refusal(m.send("lead", "a", "5", false))).toBeUndefined();
    expect(audit.kinds().filter((k) => k === "mcp.denied")).toHaveLength(7);
    m.stop();
  });

  test("a thread that went to another agent meanwhile: nothing it says is reported, and it hears no report", async () => {
    const { make, rows, sent, status, say, settle, clock } = setup();
    const m = make();
    await m.send("lead", "a", "Look into it", true);
    await m.send("a", "b", "And you?", true);
    status("a", "working");
    status("b", "working");
    clock.advance(1000);
    const handoff = { from: "claude", to: "codex", at: clock.now(), state: "done", sessionId: "s" };
    rows.set("a", { ...(rows.get("a") as Thread), agent: "codex", handoff, title: "TITLE OF CODEX" });
    say("a", "WORDS OF CODEX");
    say("b", "WORDS OF CLAUDE");
    status("a", "idle");
    status("b", "idle");
    await settle(m);
    expect(sent.slice(2).map((s) => s.to)).toEqual(["lead"]);
    expect(sent[2]?.req.text).toContain("The user gave it to Codex");
    expect(sent[2]?.req.text).not.toContain("WORDS");
    // Of what Codex does there, not even a new title.
    expect(sent[2]?.req.text).not.toContain("TITLE");
    m.stop();
  });

  test("Codex says who it is", async () => {
    const { make, rows, sent } = setup();
    for (const id of ["a", "b"]) rows.set(id, { ...(rows.get(id) as Thread), agent: "codex" });
    const m = make();
    await m.send("a", "b", "hello", false);
    expect(sent[0]?.req.text).toStartWith("Message from Codex in the thread");
    m.stop();
  });
});
