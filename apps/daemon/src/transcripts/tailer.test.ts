import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { CcxError } from "../errors";
import type { DiscoveredSession } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { makeProject, makeSession, makeThread, T0 } from "../store/fixtures";
import { tempDir } from "../testing";
import { decodeCursor } from "./page";
import {
  type AgentMetaUpdate,
  DefaultTranscriptTailer,
  type ShellTrailer,
  type TailBatch,
  type TailerOptions,
} from "./tailer";
import {
  AGENTS,
  ASLUG,
  BASIC,
  COMPACT,
  FIXTURES,
  fixturePath,
  freshCopy,
  LSLUG,
  PARENT,
  projectsRoot,
  SLUG,
  SUB,
  SUBSLUG,
} from "./test-helpers";

const tailers: DefaultTranscriptTailer[] = [];
afterEach(async () => {
  for (const t of tailers.splice(0)) await t.stop();
});

function setup(opts: { copy?: string[]; tailer?: Partial<TailerOptions> } = {}) {
  const root = projectsRoot(opts.copy);
  const store: SqliteStore = createStore({ path: ":memory:", clock: new ManualClock(T0) });
  store.insertProject(makeProject());
  const tailer = new DefaultTranscriptTailer({
    projectsDir: root,
    store,
    watch: false,
    pollIntervalMs: 0,
    debounceMs: 0,
    newSessionGraceMs: 0,
    ...opts.tailer,
  });
  tailers.push(tailer);
  const batches: TailBatch[] = [];
  const discovered: DiscoveredSession[] = [];
  const metas: AgentMetaUpdate[] = [];
  const trailers: ShellTrailer[] = [];
  tailer.onTailBatch((b) => batches.push(b));
  tailer.onNewSession((s) => discovered.push(s));
  tailer.onAgentMeta((m) => metas.push(m));
  tailer.onShellTrailer((t) => trailers.push(t));
  return { root, store, tailer, batches, discovered, metas, trailers };
}

function claim(store: SqliteStore, threadId: string, sessionId: string, over: Parameters<typeof makeSession>[0] = {}) {
  if (!store.getThread(threadId)) store.insertThread(makeThread({ id: threadId }));
  store.upsertSession(makeSession({ id: sessionId, threadId, transcriptPath: "", ...over }));
  store.updateThread(threadId, { activeSessionId: sessionId });
}

describe("locate (D2)", () => {
  test("exactly one hit across project dirs; jsonl-less dirs are fine", async () => {
    const { tailer, root } = setup();
    expect(await tailer.locate(PARENT)).toBe(join(root, LSLUG, `${PARENT}.jsonl`));
    expect(await tailer.locate("ffffffff-0000-4000-8000-000000000000")).toBeUndefined();
  });

  test("duplicate ids are a conflict, never guessed", async () => {
    const { tailer, root } = setup({ copy: [LSLUG] });
    mkdirSync(join(root, "-other"), { recursive: true });
    cpSync(join(root, LSLUG, `${PARENT}.jsonl`), join(root, "-other", `${PARENT}.jsonl`));
    const err = await tailer.locate(PARENT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("conflict");
  });

  test("ids with path characters are rejected", async () => {
    const { tailer } = setup({ copy: [] });
    expect(tailer.locate("../etc")).rejects.toThrow(CcxError);
  });
});

describe("locateAll", () => {
  test("finds what locate() finds, leaves out unknown and duplicate ids", async () => {
    const { tailer, root } = setup();
    mkdirSync(join(root, "-other"), { recursive: true });
    cpSync(join(root, SLUG, `${COMPACT}.jsonl`), join(root, "-other", `${COMPACT}.jsonl`));
    const gone = "ffffffff-0000-4000-8000-000000000000";
    const found = await tailer.locateAll([PARENT, BASIC, COMPACT, gone, "../etc"]);
    expect([...found].sort()).toEqual(
      [
        [PARENT, join(root, LSLUG, `${PARENT}.jsonl`)],
        [BASIC, join(root, SLUG, `${BASIC}.jsonl`)],
      ].sort() as [string, string][],
    );
    expect(tailer.locate(COMPACT)).rejects.toThrow(CcxError);
  });
});

describe("page (GET /v1/threads/:id/transcript, D7)", () => {
  test("active chain only: the abandoned rewind branch is skipped; oldest first", async () => {
    const { tailer, store } = setup({ copy: [SLUG] });
    claim(store, "thr_a", BASIC);
    const page = await tailer.page({ threadId: "thr_a" });
    expect(page.sessionId).toBe(BASIC);
    expect(page.nextCursor).toBeUndefined();
    const uuids = page.messages.map((m) => m.uuid);
    expect(uuids).not.toContain("b-u2");
    expect(uuids).not.toContain("b-a2");
    expect(uuids).toEqual([
      "b-u1",
      "b-a1t",
      "b-a1",
      "b-s1",
      "b-u2r",
      "b-a3",
      "b-r3",
      "b-a4",
      "b-lc",
      "b-lc2",
      "b-peer",
      "b-err",
      "b-info",
      "b-a5",
    ]);
  });

  test("compact boundary is spliced to the pre-compact history and carries the summary", async () => {
    const { tailer, store } = setup({ copy: [SLUG] });
    claim(store, "thr_a", COMPACT);
    const page = await tailer.page({ threadId: "thr_a" });
    expect(page.messages.map((m) => m.uuid)).toEqual(["c-u1", "c-a1", "c-u2", "c-a2", "c-cb", "c-u3", "c-a3"]);
    expect(page.messages[4]).toMatchObject({
      kind: "compact_boundary",
      trigger: "manual",
      preTokens: 12000,
      logicalParentUuid: "c-a2",
      summary: expect.stringContaining("KIWI, MANGO"),
    });
  });

  test("pages backwards with an opaque cursor", async () => {
    const { tailer, store } = setup({ copy: [SLUG] });
    claim(store, "thr_a", BASIC);
    const all = (await tailer.page({ threadId: "thr_a" })).messages.map((m) => m.uuid);
    const p1 = await tailer.page({ threadId: "thr_a", limit: 5 });
    expect(p1.messages.map((m) => m.uuid)).toEqual(all.slice(-5));
    expect(decodeCursor(p1.nextCursor as string)).toBe(all[all.length - 5] as string);
    const p2 = await tailer.page({ threadId: "thr_a", limit: 5, cursor: p1.nextCursor as string });
    expect(p2.messages.map((m) => m.uuid)).toEqual(all.slice(-10, -5));
    const p3 = await tailer.page({ threadId: "thr_a", limit: 5, cursor: p2.nextCursor as string });
    expect(p3.messages.map((m) => m.uuid)).toEqual(all.slice(0, -10));
    expect(p3.nextCursor).toBeUndefined();
  });

  test("errors: unknown thread 404, foreign session 404, bad limit/cursor 400", async () => {
    const { tailer, store } = setup({ copy: [SLUG] });
    claim(store, "thr_a", BASIC);
    store.insertThread(makeThread({ id: "thr_b" }));
    const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as CcxError).code;
    expect(await code(tailer.page({ threadId: "thr_x" }))).toBe("not_found");
    expect(await code(tailer.page({ threadId: "thr_b", sessionId: BASIC }))).toBe("not_found");
    expect(await code(tailer.page({ threadId: "thr_a", limit: 0 }))).toBe("bad_request");
    expect(await code(tailer.page({ threadId: "thr_a", limit: 5000 }))).toBe("bad_request");
    expect(await code(tailer.page({ threadId: "thr_a", cursor: "garbage" }))).toBe("bad_request");
    expect(await code(tailer.page({ threadId: "thr_a", agentId: "../x" }))).toBe("bad_request");
  });

  test("thread without session or without a file yet (D4.5): empty page", async () => {
    const { tailer, store } = setup({ copy: [] });
    store.insertThread(makeThread({ id: "thr_a" }));
    expect(await tailer.page({ threadId: "thr_a" })).toEqual({ threadId: "thr_a", sessionId: "", messages: [] });
    claim(store, "thr_a", "99999999-0000-4000-8000-000000000000");
    expect((await tailer.page({ threadId: "thr_a" })).messages).toEqual([]);
  });

  test("a page of a file replaced between its parse and the read of the lines comes from the new file", async () => {
    const { tailer, store, root } = setup({ copy: [SLUG] });
    claim(store, "thr_a", BASIC);
    const p = join(root, SLUG, `${BASIC}.jsonl`);
    const file = (tag: string) =>
      Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({
          type: "user",
          uuid: `${tag}${i}`,
          parentUuid: i > 0 ? `${tag}${i - 1}` : null,
          message: { content: tag },
        }),
      ).join("\n");
    writeFileSync(p, `${file("a")}\n`);
    const messages = tailer.cache.messages.bind(tailer.cache);
    let calls = 0;
    tailer.cache.messages = async (parsed, entries) => {
      for (const e of entries) e.messages = undefined;
      writeFileSync(`${p}.new`, `${file(`b${++calls}`)}\n`);
      renameSync(`${p}.new`, p);
      return messages(parsed, entries);
    };
    // Replaced under every attempt: the last one reads the file in one go.
    expect((await tailer.page({ threadId: "thr_a" })).messages.map((m) => m.uuid)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `b3${i}`),
    );
    expect(calls).toBe(3);
  });

  test("subagent transcript, flat and nested under workflows/", async () => {
    const { tailer, store } = setup({ copy: [SUBSLUG, ASLUG] });
    claim(store, "thr_a", SUB);
    const sub = await tailer.page({ threadId: "thr_a", agentId: "af89cd99071b6f6ab" });
    expect(sub.agentId).toBe("af89cd99071b6f6ab");
    expect(sub.messages.at(-1)).toMatchObject({ kind: "assistant_text", text: "PONG", agentId: "af89cd99071b6f6ab" });
    claim(store, "thr_b", AGENTS);
    const wf = await tailer.page({ threadId: "thr_b", agentId: "a0000000000000w01" });
    expect(wf.messages.map((m) => m.uuid)).toEqual(["w-u1", "w-a1"]);
    expect((await tailer.page({ threadId: "thr_b", agentId: "anotthere" })).messages).toEqual([]);
  });
});

describe("tailing (D23, D24)", () => {
  test("between full rescans a poll tick re-reads tracked sessions only (perf)", async () => {
    const { tailer, root, batches } = setup({ copy: [LSLUG] });
    await tailer.start();
    const p = join(root, LSLUG, `${PARENT}.jsonl`);
    const line = (uuid: string) =>
      `${JSON.stringify({ type: "user", uuid, parentUuid: "p-a3", timestamp: "2026-12-13T11:00:00Z", cwd: "/w", message: { content: "x" } })}\n`;
    // (flush() would read every known file; a short sleep lets only scheduled reads run.)
    appendFileSync(p, line("q-1"));
    tailer.quickScan();
    await Bun.sleep(30);
    expect(batches).toEqual([]); // not tracked: left to the watch / the next full rescan
    tailer.track(PARENT, { transcriptPath: p });
    await Bun.sleep(30);
    batches.length = 0;
    appendFileSync(p, line("q-2"));
    tailer.quickScan();
    await Bun.sleep(30);
    expect(batches.flatMap((b) => b.messages.map((m) => m.uuid))).toEqual(["q-2"]);
  });

  test("the poll timer's full rescan finds new files and appends without a watch", async () => {
    const { tailer, root, batches } = setup({ copy: [LSLUG], tailer: { pollIntervalMs: 10 } });
    await tailer.start();
    const user = (uuid: string) => `${JSON.stringify({ type: "user", uuid, message: { content: "x" } })}\n`;
    appendFileSync(join(root, LSLUG, `${PARENT}.jsonl`), user("old-file"));
    mkdirSync(join(root, SLUG), { recursive: true });
    writeFileSync(join(root, SLUG, "66666666-0000-4000-8000-000000000002.jsonl"), user("new-file"));
    const uuids = () => batches.flatMap((b) => b.messages.map((m) => m.uuid)).sort();
    const deadline = Date.now() + 5000;
    while (uuids().length < 2 && Date.now() < deadline) await Bun.sleep(5);
    expect(uuids()).toEqual(["new-file", "old-file"]);
  });

  test("files present at start are tailed from EOF; appended lines arrive as one batch per read", async () => {
    const { tailer, store, root, batches } = setup({ copy: [LSLUG] });
    claim(store, "thr_a", PARENT);
    await tailer.start();
    await tailer.flush();
    expect(batches).toEqual([]);
    const p = join(root, LSLUG, `${PARENT}.jsonl`);
    const line = JSON.stringify({
      type: "user",
      uuid: "p-u4",
      parentUuid: "p-a3",
      timestamp: "2026-12-13T11:00:00Z",
      cwd: "/w",
      message: { content: "next" },
    });
    appendFileSync(p, line.slice(0, 20));
    tailer.scan();
    await tailer.flush();
    expect(batches).toEqual([]);
    appendFileSync(p, `${line.slice(20)}\n`);
    tailer.scan();
    await tailer.flush();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ sessionId: PARENT, newFile: false, reset: false, cwd: "/w" });
    expect(batches[0]?.messages.map((m) => m.uuid)).toEqual(["p-u4"]);
  });

  test("a file created after start is read from byte 0; rewrite never duplicates messages", async () => {
    const { tailer, root, batches } = setup({ copy: [] });
    await tailer.start();
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${BASIC}.jsonl`);
    writeFileSync(p, readFileSync(fixturePath(SLUG, `${BASIC}.jsonl`)));
    tailer.scan();
    await tailer.flush();
    expect(batches).toHaveLength(1);
    expect(batches[0]?.newFile).toBe(true);
    const n = batches[0]?.messages.length ?? 0;
    expect(n).toBeGreaterThan(10);
    // CC rewrites the file in place (same content + one new line): only the new line is emitted.
    writeFileSync(
      `${p}.tmp`,
      `${readFileSync(p, "utf8")}${JSON.stringify({ type: "user", uuid: "b-new", parentUuid: "b-a5", message: { content: "more" } })}\n`,
    );
    renameSync(`${p}.tmp`, p);
    tailer.scan();
    await tailer.flush();
    expect(batches).toHaveLength(2);
    expect(batches[1]?.reset).toBe(true);
    expect(batches[1]?.messages.map((m) => m.uuid)).toEqual(["b-new"]);
  });

  test("a large new file is emitted in parts between which the event loop runs: same lines, same order, once", async () => {
    const { tailer, root, batches, discovered } = setup({ copy: [] });
    await tailer.start();
    const sid = "66666666-0000-4000-8000-000000000000";
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${sid}.jsonl`);
    const user = (uuid: string) =>
      `${JSON.stringify({ type: "user", uuid, message: { content: "é".repeat(3000) } })}\n`;
    const uuids = Array.from({ length: 400 }, (_, i) => `n${i}`); // 2.4 MB
    // One line longer than a part, the cwd in the first part and the origin in the last one.
    const blob = `${JSON.stringify({ type: "api-request-blob", cwd: "/w", blob: "ế".repeat(300_000) })}\n`;
    const origin = `${JSON.stringify({ type: "derived-from", sessions: [{ id: PARENT, via: "fork" }] })}\n`;
    writeFileSync(p, blob + uuids.map(user).join("") + origin);
    let turns = 0;
    let done = false;
    const count = () => {
      turns++;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    tailer.scan();
    const flushed = tailer.flush();
    // Written while the read is under way.
    await Bun.sleep(0);
    appendFileSync(p, user("late"));
    await flushed;
    tailer.scan();
    await tailer.flush();
    done = true;
    expect(turns).toBeGreaterThan(5);
    expect(batches.length).toBeGreaterThan(5);
    expect(batches.flatMap((b) => b.messages.map((m) => m.uuid))).toEqual([...uuids, "late"]);
    expect(batches.every((b) => b.newFile && !b.reset)).toBe(true);
    expect(batches.map((b) => b.more).lastIndexOf(true)).toBeLessThan(batches.length - 1);
    expect(discovered).toEqual([{ sessionId: sid, path: p, cwd: "/w", derivedFrom: [{ id: PARENT, via: "fork" }] }]);

    // Replaced while it is read: from the start again, without the lines already seen.
    batches.length = 0;
    writeFileSync(`${p}.tmp`, uuids.map(user).join("") + user("late") + user("after"));
    renameSync(`${p}.tmp`, p);
    tailer.scan();
    const reading = tailer.flush();
    writeFileSync(`${p}.tmp`, uuids.map(user).join("") + user("late") + user("after") + user("last"));
    renameSync(`${p}.tmp`, p);
    await reading;
    tailer.scan();
    await tailer.flush();
    expect(batches.flatMap((b) => b.messages.map((m) => m.uuid))).toEqual(["after", "last"]);
    expect(batches.some((b) => b.reset)).toBe(true);
  });

  test("stop() ends a read that is under way", async () => {
    const { tailer, root, batches } = setup({ copy: [] });
    await tailer.start();
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const line = (uuid: string) =>
      `${JSON.stringify({ type: "user", uuid, message: { content: "x".repeat(9000) } })}\n`;
    writeFileSync(
      join(dir, "66666666-0000-4000-8000-000000000001.jsonl"),
      Array.from({ length: 300 }, (_, i) => line(`s${i}`)).join(""),
    );
    tailer.scan();
    const flushed = tailer.flush();
    await tailer.stop();
    await flushed;
    const seen = batches.length;
    expect(seen).toBeGreaterThan(0);
    await Bun.sleep(20);
    expect(batches.length).toBe(seen);
  });

  test("compact summary arriving in a later batch re-sends the boundary with the summary", async () => {
    const { tailer, root, batches } = setup({ copy: [] });
    await tailer.start();
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const src = readFileSync(fixturePath(SLUG, `${COMPACT}.jsonl`), "utf8").split("\n");
    const p = join(dir, `${COMPACT}.jsonl`);
    writeFileSync(p, `${src.slice(0, 5).join("\n")}\n`); // up to and including the boundary
    tailer.scan();
    await tailer.flush();
    appendFileSync(p, `${src.slice(5).join("\n")}`);
    await tailer.flush();
    const second = batches[1]?.messages ?? [];
    expect(second[0]).toMatchObject({
      kind: "compact_boundary",
      uuid: "c-cb",
      summary: expect.stringContaining("KIWI"),
    });
  });

  test("unclaimed new main file → onNewSession once (D10); claimed ones are not reported", async () => {
    const { tailer, store, root, discovered } = setup({ copy: [] });
    claim(store, "thr_a", PARENT);
    await tailer.start();
    mkdirSync(join(root, LSLUG), { recursive: true });
    for (const sid of [PARENT, "10000000-0000-4000-8000-0000000000bb"]) {
      freshCopy(fixturePath(LSLUG, `${sid}.jsonl`), join(root, LSLUG, `${sid}.jsonl`));
    }
    tailer.scan();
    await tailer.flush();
    appendFileSync(join(root, LSLUG, "10000000-0000-4000-8000-0000000000bb.jsonl"), "\n");
    await tailer.flush();
    expect(discovered).toEqual([
      {
        sessionId: "10000000-0000-4000-8000-0000000000bb",
        path: join(root, LSLUG, "10000000-0000-4000-8000-0000000000bb.jsonl"),
        cwd: "/Users/USER/src/demo",
        derivedFrom: [{ id: PARENT, via: "background" }],
      },
    ]);
  });

  test("at start, a recent unclaimed session (begun while the daemon was down) is reported at once; old or claimed ones are not", async () => {
    const { tailer, store, root, discovered } = setup({ copy: [LSLUG] });
    claim(store, "thr_a", PARENT);
    const old = join(root, LSLUG, "10000000-0000-4000-8000-0000000000bb.jsonl");
    const recent = join(root, LSLUG, "10000000-0000-4000-8000-0000000000cc.jsonl");
    // A fresh checkout gives every fixture a recent mtime: age them all, then add the recent one.
    const hoursAgo = new Date(Date.now() - 3 * 3600_000);
    for (const f of readdirSync(join(root, LSLUG))) {
      if (f.endsWith(".jsonl")) utimesSync(join(root, LSLUG, f), hoursAgo, hoursAgo);
    }
    cpSync(old, recent);
    await tailer.start();
    await tailer.flush();
    // No append needed: reported from the start-up scan (the pipeline reads its cwd and title itself).
    expect(discovered.map((d) => d.sessionId)).toEqual(["10000000-0000-4000-8000-0000000000cc"]);
    expect(discovered[0]?.path).toBe(recent);
  });

  test("a workflow's agent knows its run, the run's name and the phase", async () => {
    const { tailer, store, root, metas } = setup({ copy: [] });
    claim(store, "thr_a", AGENTS);
    await tailer.start();
    const session = join(root, ASLUG, AGENTS);
    const run = join(session, "subagents", "workflows", "wf_12ab-34");
    mkdirSync(run, { recursive: true });
    mkdirSync(join(session, "workflows", "scripts"), { recursive: true });
    writeFileSync(join(root, ASLUG, `${AGENTS}.jsonl`), "");
    writeFileSync(join(session, "workflows", "scripts", "review-changes-wf_12ab-34.js"), "");
    writeFileSync(
      join(run, "agent-a0000000000000b01.meta.json"),
      JSON.stringify({ agentType: "workflow-subagent", description: "check:mac", workflowPhase: "Check" }),
    );
    tailer.track(AGENTS, { transcriptPath: join(root, ASLUG, `${AGENTS}.jsonl`) });
    tailer.scan();
    await tailer.flush();
    expect(metas.find((m) => m.agentId === "a0000000000000b01")?.meta.workflow).toEqual({
      id: "wf_12ab-34",
      name: "review-changes",
      phase: "Check",
    });
  });

  test("meta.json changes are re-read; workflow agents carry no toolUseId (Q16)", async () => {
    const { tailer, store, root, metas } = setup({ copy: [] });
    claim(store, "thr_a", AGENTS);
    await tailer.start();
    freshCopy(join(FIXTURES, "projects", ASLUG), join(root, ASLUG));
    tailer.track(AGENTS, { transcriptPath: join(root, ASLUG, `${AGENTS}.jsonl`) });
    await tailer.flush();
    const byAgent = Object.fromEntries(metas.map((m) => [m.agentId, m]));
    expect(byAgent.adddddddddddddd01?.meta).toEqual({
      toolUseId: "toolu_d_agent",
      description: "fork it",
      agentType: "fork",
    });
    expect(byAgent.a0000000000000w01?.meta).toEqual({
      description: "phase 1",
      agentType: "workflow-subagent",
      finished: true,
      workflow: { id: "wf_0001", phase: "p1" },
    });
    expect(byAgent.a0000000000000w01?.transcriptPath).toEndWith("workflows/wf_0001/agent-a0000000000000w01.jsonl");
    const metaPath = join(root, ASLUG, AGENTS, "subagents", "agent-adddddddddddddd01.meta.json");
    writeFileSync(metaPath, JSON.stringify({ toolUseId: "toolu_d_agent", finished: true, extra: 1 }));
    tailer.scan();
    await tailer.flush();
    expect(metas.at(-1)).toMatchObject({ agentId: "adddddddddddddd01", meta: { finished: true } });
  });

  test("shell .output trailers (exit code, killed); symlinks skipped", async () => {
    const { tailer, trailers } = setup({ copy: [] });
    await tailer.start();
    const tasks = join(tempDir("tasks-"), "tasks");
    cpSync(join(FIXTURES, "tasks"), tasks, { recursive: true });
    symlinkSync(join(tasks, "bdone0001.output"), join(tasks, "alink.output"));
    tailer.watchShellOutput("s", "bdone0001", join(tasks, "bdone0001.output"));
    tailer.watchShellOutput("s", "bfail0001", join(tasks, "bfail0001.output"));
    tailer.watchShellOutput("s", "bkill0001", join(tasks, "bkill0001.output"));
    tailer.watchShellOutput("s", "brun00001", join(tasks, "brun00001.output"));
    tailer.watchShellOutput("s", "alink", join(tasks, "alink.output"));
    expect(trailers.map((t) => [t.backgroundTaskId, t.exitCode, t.killed])).toEqual([
      ["bdone0001", 0, false],
      ["bfail0001", 2, false],
      ["bkill0001", undefined, true],
    ]);
    appendFileSync(join(tasks, "brun00001.output"), "[exited with code 0]\n");
    tailer.scan();
    expect(trailers.at(-1)).toMatchObject({ backgroundTaskId: "brun00001", exitCode: 0 });
  });

  test("track() arms a predicted path from cwd before the file exists", async () => {
    const { tailer, root, batches, store } = setup({ copy: [] });
    const cwd = tempDir("cwd-");
    const sid = "77777777-0000-4000-8000-000000000000";
    claim(store, "thr_a", sid);
    await tailer.start();
    tailer.track(sid, { cwd });
    const { predictProjectDir } = await import("./paths");
    const dir = predictProjectDir(root, cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${sid}.jsonl`),
      `${JSON.stringify({ type: "user", uuid: "x1", message: { content: "hi" } })}\n`,
    );
    tailer.scan();
    await tailer.flush();
    expect(batches.map((b) => b.sessionId)).toEqual([sid]);
  });

  test("real fs.watch delivers appends without a rescan", async () => {
    const { tailer, root, batches } = setup({ copy: [], tailer: { watch: true, debounceMs: 20 } });
    mkdirSync(join(root, SLUG), { recursive: true });
    const p = join(root, SLUG, "88888888-0000-4000-8000-000000000000.jsonl");
    writeFileSync(p, "");
    await tailer.start();
    appendFileSync(p, `${JSON.stringify({ type: "user", uuid: "w1", message: { content: "watched" } })}\n`);
    const deadline = Date.now() + 5000;
    while (batches.length === 0 && Date.now() < deadline) await Bun.sleep(25);
    expect(batches[0]?.messages[0]).toMatchObject({ kind: "user", text: "watched" });
  });
});

describe("transcripts the daemon writes itself", () => {
  test("read like Claude Code's, and never taken for a session somebody started elsewhere", async () => {
    const own = tempDir("own-");
    const { store, tailer, batches, discovered } = setup({ tailer: { ownDirs: [own] } });
    const line = (uuid: string, text: string, parentUuid?: string) =>
      `${JSON.stringify({ uuid, parentUuid, type: "user", cwd: "/r", message: { role: "user", content: text } })}\n`;
    const write = (id: string) => {
      mkdirSync(join(own, id));
      writeFileSync(join(own, id, `${id}.jsonl`), line(`${id}-1`, "hello"));
    };
    write("before");
    await tailer.start();
    write("codex1");
    claim(store, "thr_c", "codex1");
    write("nobodys");
    tailer.scan();
    await tailer.flush();
    appendFileSync(join(own, "codex1", "codex1.jsonl"), line("codex1-2", "more", "codex1-1"));
    tailer.track("codex1", { transcriptPath: join(own, "codex1", "codex1.jsonl") });
    await tailer.flush();
    const heard = batches.filter((b) => b.sessionId === "codex1").flatMap((b) => b.messages.map((m) => m.uuid));
    expect(heard).toEqual(["codex1-1", "codex1-2"]);
    expect(await tailer.locate("codex1")).toBe(join(own, "codex1", "codex1.jsonl"));
    expect([...(await tailer.locateAll(["codex1", "before", "none"])).keys()]).toEqual(["codex1", "before"]);
    expect((await tailer.page({ threadId: "thr_c" })).messages).toHaveLength(2);
    expect(discovered.filter((d) => d.path.startsWith(own))).toEqual([]);
  });
});
