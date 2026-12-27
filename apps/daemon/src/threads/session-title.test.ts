/**
 * SessionTitleSync with a real store and bus, fake delivery and writer checks, transcripts in temp dirs only.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeSession, makeThread } from "../store/fixtures";
import { tempDir } from "../testing";
import {
  appendSessionTitle,
  type IngestedTitle,
  isAutoForkName,
  SessionTitleSync,
  sessionTitleLines,
  type TitleDelivery,
} from "./session-title";

const SID = "aaaaaaaa-0000-4000-8000-000000000001";

let store: SqliteStore;
let bus: InMemoryEventBus;
let delivery: TitleDelivery;
let delivered: string[];
let writerFree: boolean;
let applied: string[];
let autos: string[];
let transcript: string;
let sync: SessionTitleSync;

function make(): SessionTitleSync {
  return new SessionTitleSync({
    store,
    bus,
    deliver: async (_threadId, title) => {
      delivered.push(title);
      return delivery;
    },
    writerFree: async () => writerFree,
    apply: (threadId, title) => {
      applied.push(title);
      store.updateThread(threadId, { title, titleSource: "user" });
    },
    autoTitle: (_threadId, title) => autos.push(title),
    retryMs: 0,
  });
}

const thread = (id = "thr_a") => {
  const t = store.getThread(id);
  if (!t) throw new Error(`no ${id}`);
  return t;
};

const ingest = (title: string, over: Partial<IngestedTitle> = {}) =>
  sync.ingest({
    threadId: "thr_a",
    sessionId: SID,
    source: "custom-title",
    title,
    explicit: false,
    newFile: false,
    ...over,
  });

const BASE_LINE = `${JSON.stringify({ type: "user", uuid: "u1", sessionId: SID, message: { role: "user", content: "hi" } })}\n`;

beforeEach(() => {
  store = createStore({ path: ":memory:", clock: new ManualClock() });
  bus = new InMemoryEventBus();
  store.insertProject(makeProject());
  transcript = join(tempDir("titles-"), `${SID}.jsonl`);
  writeFileSync(transcript, BASE_LINE);
  store.insertThread(makeThread({ id: "thr_a", title: "old" }));
  store.upsertSession(makeSession({ id: SID, threadId: "thr_a", transcriptPath: transcript }));
  store.updateThread("thr_a", { activeSessionId: SID });
  delivery = "sent";
  delivered = [];
  writerFree = true;
  applied = [];
  autos = [];
  sync = make();
});

describe("the line format", () => {
  test("exactly the two lines Claude Code writes for /rename and --name", () => {
    expect(sessionTitleLines(SID, 'fix "cart" ✓')).toBe(
      `{"type":"custom-title","customTitle":"fix \\"cart\\" ✓","sessionId":"${SID}"}\n` +
        `{"type":"agent-name","agentName":"fix \\"cart\\" ✓","sessionId":"${SID}"}\n`,
    );
  });

  test("append refuses a missing, empty or half-written file", () => {
    const dir = tempDir("titles-append-");
    expect(appendSessionTitle(join(dir, "missing.jsonl"), SID, "x")).toBe(false);
    const empty = join(dir, "empty.jsonl");
    writeFileSync(empty, "");
    expect(appendSessionTitle(empty, SID, "x")).toBe(false);
    const partial = join(dir, "partial.jsonl");
    writeFileSync(partial, `${BASE_LINE}{"type":"assist`);
    expect(appendSessionTitle(partial, SID, "x")).toBe(false);
    expect(readFileSync(partial, "utf8")).toBe(`${BASE_LINE}{"type":"assist`);
  });

  test("Claude's automatic fork names", () => {
    expect(isAutoForkName("Remember codeword MANGO (Branch)")).toBe(true);
    expect(isAutoForkName("readme ideas (Branch 2)")).toBe(true);
    expect(isAutoForkName("Branch cleanup")).toBe(false);
  });
});

describe("ccx → Claude", () => {
  test("bug 20: a thread of another agent: nothing is typed or written, also not what was waiting", async () => {
    delivery = "busy";
    await sync.request("thr_a", "for Claude");
    store.updateThread("thr_a", { agent: "codex" });
    delivery = "absent";
    delivered = [];
    await sync.flush("thr_a");
    await sync.request("thr_a", "for Codex");
    expect(delivered).toEqual([]);
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
    expect(readFileSync(transcript, "utf8")).toBe(BASE_LINE);
  });

  test("idle claude: /rename is delivered once; the same value again is not re-sent", async () => {
    await sync.request("thr_a", "fix cart");
    expect(delivered).toEqual(["fix cart"]);
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
    await sync.request("thr_a", "fix cart");
    expect(delivered).toEqual(["fix cart"]);
    expect(readFileSync(transcript, "utf8")).toBe(BASE_LINE);
  });

  test("busy claude: queued, latest title wins, delivered when the thread is idle again", async () => {
    delivery = "busy";
    await sync.request("thr_a", "first");
    await sync.request("thr_a", "second");
    expect(sync.pendingTitle("thr_a")).toBe("second");
    delivery = "sent";
    delivered = [];
    bus.publish("thread.status", { threadId: "thr_a", status: "working", previousStatus: "idle" }, "thr_a");
    await Bun.sleep(5);
    expect(delivered).toEqual([]); // not idle yet: nothing tried
    bus.publish("thread.status", { threadId: "thr_a", status: "idle", previousStatus: "working" }, "thr_a");
    await sync.flush("thr_a");
    expect(delivered).toEqual(["second"]);
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
  });

  test("no claude and no writer: the custom-title + agent-name lines are appended to the transcript", async () => {
    delivery = "absent";
    await sync.request("thr_a", "named offline");
    expect(readFileSync(transcript, "utf8")).toBe(BASE_LINE + sessionTitleLines(SID, "named offline"));
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
  });

  test("no claude here but something may write the transcript: nothing is written, the title stays queued", async () => {
    delivery = "absent";
    writerFree = false;
    await sync.request("thr_a", "careful");
    expect(readFileSync(transcript, "utf8")).toBe(BASE_LINE);
    expect(sync.pendingTitle("thr_a")).toBe("careful");
    // A later launch by ccx takes it as --name.
    expect(sync.launchName(thread(), false)).toBe("careful");
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
    expect(sync.launchName(thread(), false)).toBeUndefined();
  });

  test("a session without a transcript is not named; a new session of a user-named thread gets --name", async () => {
    store.upsertSession(makeSession({ id: "s-empty", threadId: "thr_a", transcriptPath: "" }));
    store.updateThread("thr_a", { activeSessionId: "s-empty" });
    delivery = "absent";
    await sync.request("thr_a", "nothing yet");
    expect(sync.pendingTitle("thr_a")).toBeUndefined();
    expect(sync.launchName(thread(), true)).toBe("old"); // the thread's own (user) title
    store.updateThread("thr_a", { titleSource: "prompt" });
    expect(sync.launchName(thread(), true)).toBeUndefined();
  });

  test("terminal tabs never get --name (ccx launches a shell there)", () => {
    store.insertThread(makeThread({ id: "thr_t", kind: "terminal", title: "my tab" }));
    expect(sync.launchName(thread("thr_t"), true)).toBeUndefined();
  });
});

describe("Claude → ccx", () => {
  test("/rename in the TUI renames the thread (titleSource user); repeats are ignored", () => {
    store.updateThread("thr_a", { titleSource: "prompt" });
    ingest("from claude", { explicit: true });
    expect(applied).toEqual(["from claude"]);
    expect(store.getThread("thr_a")).toMatchObject({ title: "from claude", titleSource: "user" });
    ingest("from claude"); // Claude re-appends the name every turn
    expect(applied).toEqual(["from claude"]);
    ingest("renamed again");
    expect(applied).toEqual(["from claude", "renamed again"]);
  });

  test("tailing from mid-file: the first name seen is a baseline unless a /rename came with it", () => {
    ingest("already named");
    expect(applied).toEqual([]);
    ingest("changed later");
    expect(applied).toEqual(["changed later"]);
  });

  test("a new file (session started elsewhere with --name) names its thread at once", () => {
    ingest("claude -n name", { newFile: true });
    expect(applied).toEqual(["claude -n name"]);
  });

  test("not the active session, Claude's fork names, ai-title over a user title", () => {
    ingest("other", { sessionId: "another-session", newFile: true });
    ingest("Do the thing (Branch)", { newFile: true });
    expect(applied).toEqual([]);
    ingest("An AI title", { source: "ai-title", newFile: true });
    expect(applied).toEqual([]);
    expect(autos).toEqual(["An AI title"]); // automatic titles only; ThreadService.autoTitle never overrides `user`
  });
});

describe("no loops", () => {
  test("a rename from ccx that comes back as custom-title does not bounce", async () => {
    await sync.request("thr_a", "B");
    store.updateThread("thr_a", { title: "B" });
    ingest("B", { explicit: true });
    expect(applied).toEqual([]);
    expect(delivered).toEqual(["B"]);
  });

  test("a stale echo of an older ccx title is ignored; Claude's own newer name still applies", async () => {
    await sync.request("thr_a", "A");
    await sync.request("thr_a", "B");
    store.updateThread("thr_a", { title: "B" });
    ingest("A", { explicit: true });
    ingest("B", { explicit: true });
    expect(applied).toEqual([]);
    ingest("B 2", { explicit: true }); // Claude made it unique among live sessions
    expect(applied).toEqual(["B 2"]);
    // The user may go back to an older name in Claude: it applies.
    ingest("A", { explicit: true });
    expect(applied).toEqual(["B 2", "A"]);
    expect(delivered).toEqual(["A", "B"]); // nothing was sent back to Claude
  });

  test("while a ccx title is queued, Claude re-appending the old name does not revert it", async () => {
    delivery = "busy";
    await sync.request("thr_a", "new");
    store.updateThread("thr_a", { title: "new" });
    ingest("old name", { explicit: true });
    expect(applied).toEqual([]);
    expect(sync.pendingTitle("thr_a")).toBe("new");
    ingest("new");
    expect(sync.pendingTitle("thr_a")).toBeUndefined(); // our echo settles it
    expect(applied).toEqual([]);
  });
});
