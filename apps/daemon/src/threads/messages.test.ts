import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, Thread, TranscriptMessage } from "@ccx/protocol";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import { MemoryAuditLog } from "../permissions/audit";
import { REPORT_KEPT_MS, SETTLE_MS, START_MS, ThreadMessages, type ThreadMessagesDeps } from "./messages";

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
  const sent: { to: string; req: PromptRequest }[] = [];
  const refuse = new Set<string>();
  let onStatus: (e: { payload: { threadId: string; status: Thread["status"] } }) => void = () => {};
  const make = () => {
    const m = new ThreadMessages({
      store: {
        getThread: (id: string) => rows.get(id),
        listAgents: (f: { sessionId?: string }) => (agents.has(f.sessionId ?? "") ? [{}] : []),
      } as unknown as ThreadMessagesDeps["store"],
      bus: {
        on: (_type: string, listener: typeof onStatus) => {
          onStatus = listener;
          return () => {};
        },
      } as unknown as ThreadMessagesDeps["bus"],
      threads: {
        sendPrompt: async (to, req) => {
          if (refuse.has(to)) throw new CcxError("conflict", "a dialog is open");
          sent.push({ to, req });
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
    onStatus({ payload: { threadId: id, status: value } });
  };
  const say = (id: string, text: string) =>
    said.set(id, [{ kind: "assistant_text", uuid: "u", ts: clock.now(), text } as TranscriptMessage]);
  /** The turn is over, and stays so. */
  const settle = async (m: ThreadMessages) => {
    await m.tick();
    clock.advance(SETTLE_MS);
    await m.tick();
  };
  return { rows, clock, audit, agents, sent, refuse, make, status, say, settle };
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

  test("threads that stop together are told in one message; deleted and never started ones too", async () => {
    const { make, sent, status, settle, rows, clock } = setup();
    const m = make();
    m.expect("lead", "a");
    m.expect("lead", "b");
    status("a", "working");
    rows.delete("a");
    clock.advance(START_MS);
    // The deleted one is known at once; the other has to be still for a moment.
    await m.tick();
    expect(sent[0]?.req.text).toContain("It was deleted.");
    await settle(m);
    expect(sent[1]?.req.text).toContain("has not started to work");
    m.expect("lead", "b");
    rows.set("a", thread("a"));
    m.expect("lead", "a");
    status("a", "working");
    status("b", "working");
    status("a", "idle");
    status("b", "exited");
    await settle(m);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.req.text).toContain("2 threads you asked");
    expect(sent[2]?.req.text).toContain("not running there any more (exited)");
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
    rows.set("a", { ...(rows.get("a") as Thread), agent: "codex", handoff });
    say("a", "WORDS OF CODEX");
    say("b", "WORDS OF CLAUDE");
    status("a", "idle");
    status("b", "idle");
    await settle(m);
    expect(sent.slice(2).map((s) => s.to)).toEqual(["lead"]);
    expect(sent[2]?.req.text).toContain("The user gave it to Codex");
    expect(sent[2]?.req.text).not.toContain("WORDS");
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
