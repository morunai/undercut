/**
 * Stand-in for `codex app-server`: a few of its methods over the same transport, in the order and with the gaps that were
 * seen of the real one (a conversation without a message cannot be resumed, a turn that runs lists only what is done,
 * `idle` comes just before `turn/completed`). Tests can make it say anything (`say`) and answer anything (`answers`).
 *
 * A prompt is echoed. `slow` goes on until something ends it.
 */
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import type { ServerWebSocket } from "bun";
import type { CodexItem, CodexTurn } from "../../src/codex/translate";

export interface FakeThread {
  id: string;
  createdAt: number;
  updatedAt: number;
  preview: string;
  ephemeral: boolean;
  parentThreadId: string | null;
  forkedFromId: string | null;
  cwd: string;
  status: { type: string; activeFlags?: string[] };
}
type Socket = ServerWebSocket<{ follows: Set<string> }>;
type Params = Record<string, unknown> & { threadId: string };
/** `undefined`: no answer. An Error is refused with its message. */
type Answer = (params: Params) => unknown;

const now = () => Math.floor(Date.now() / 1000);

export function fakeCodexServer(socket: string) {
  const threads = new Map<string, FakeThread>();
  const turns = new Map<string, CodexTurn[]>();
  const calls: { method: string; params: Params }[] = [];
  const answers = new Map<string, Answer>();
  /** Items that run, by turn: only `thread/resume` tells of them. */
  const begun = new Map<string, CodexItem[]>();
  /** What clients answered to the server's own requests; the first answer to each counts. */
  const replies: { id: number; result: unknown }[] = [];
  const clients = new Set<Socket>();

  /** To every client, or to those that follow the conversation. */
  const say = (method: string, params: object, only?: string, id?: number) => {
    const raw = JSON.stringify({ method, params, ...(id === undefined ? {} : { id }) });
    for (const c of clients) if (only === undefined || c.data.follows.has(only)) c.send(raw);
  };
  const thread = (id: string): FakeThread => {
    const t = threads.get(id);
    if (!t) throw new Error(`no rollout found for thread id ${id}`);
    return t;
  };
  const status = (id: string, type: string, activeFlags: string[] = []) => {
    thread(id).status = type === "active" ? { type, activeFlags } : { type };
    say("thread/status/changed", { threadId: id, status: thread(id).status });
  };
  const turnsOf = (id: string) => turns.get(id) ?? [];
  const running = (id: string) => turnsOf(id).find((t) => t.status === "inProgress");

  const open = (opts: Partial<FakeThread> = {}): FakeThread => {
    const t: FakeThread = {
      id: randomUUID(),
      createdAt: now(),
      updatedAt: now(),
      preview: "",
      ephemeral: false,
      parentThreadId: null,
      forkedFromId: null,
      cwd: process.cwd(),
      status: { type: "idle" },
      ...opts,
    };
    threads.set(t.id, t);
    turns.set(t.id, []);
    say("thread/started", { thread: t });
    return t;
  };
  /** An item as it begins and, unless `done` is false, as it is finished: only then it is in the list. */
  const item = (id: string, body: Partial<CodexItem> & { type: string }, done = true): CodexItem => {
    const turn = running(id);
    const full = { id: randomUUID(), startedAtMs: Date.now(), completedAtMs: null, ...body } as CodexItem;
    say("item/started", { threadId: id, turnId: turn?.id, item: full }, id);
    if (done) finishItem(id, full);
    else if (turn) begun.set(turn.id, [...(begun.get(turn.id) ?? []), full]);
    return full;
  };
  const finishItem = (id: string, body: CodexItem) => {
    const turn = running(id);
    const full = { ...body, completedAtMs: Date.now() };
    if (turn)
      begun.set(
        turn.id,
        (begun.get(turn.id) ?? []).filter((i) => i.id !== body.id),
      );
    turn?.items?.push(full);
    say("item/completed", { threadId: id, turnId: turn?.id, item: full }, id);
  };
  const user = (id: string, text: string, clientId: unknown = null) =>
    item(id, { type: "userMessage", clientId, content: [{ type: "text", text }] });
  const begin = (id: string, text?: string, clientId?: unknown): CodexTurn => {
    const turn: CodexTurn = { id: randomUUID(), status: "inProgress", items: [], error: null, startedAt: now() };
    turnsOf(id).push(turn);
    Object.assign(thread(id), { updatedAt: now(), ...(text && !thread(id).preview ? { preview: text } : {}) });
    status(id, "active");
    say("turn/started", { threadId: id, turn: { ...turn, items: [] } }, id);
    if (text !== undefined) user(id, text, clientId);
    return turn;
  };
  const end = (id: string, as = "completed", error: CodexTurn["error"] = null) => {
    const turn = running(id);
    if (!turn) return;
    Object.assign(turn, { status: as, error, completedAt: now() });
    status(id, as === "failed" ? "systemError" : "idle");
    say("turn/completed", { threadId: id, turn: { ...turn, items: [] } }, id);
  };
  const run = (id: string, text: string, clientId: unknown) => {
    const turn = begin(id, text, clientId);
    if (text.startsWith("slow")) return turn;
    item(id, { type: "agentMessage", text: `Echo: ${text}` });
    end(id);
    return turn;
  };
  const textOf = (p: Params) => (p.input as { text: string }[])[0]?.text ?? "";

  const own: Record<string, Answer> = {
    initialize: () => ({ userAgent: "fake" }),
    "account/read": () => ({ account: null, requiresOpenaiAuth: false }),
    "thread/loaded/list": () => ({ data: [...threads.keys()] }),
    "thread/read": (p) => ({ thread: thread(p.threadId) }),
    "thread/start": () => ({ thread: open() }),
    "thread/resume": (p) => {
      if (!threads.has(p.threadId) && turns.size === 0) open({ id: p.threadId, createdAt: 1, preview: "from before" });
      if (!thread(p.threadId).preview) throw new Error(`no rollout found for thread id ${p.threadId}`);
      const newest = turnsOf(p.threadId).at(-1);
      const now = newest && { ...newest, items: [...(newest.items ?? []), ...(begun.get(newest.id) ?? [])] };
      return {
        thread: thread(p.threadId),
        ...(p.initialTurnsPage ? { initialTurnsPage: { data: now ? [now] : [] } } : {}),
      };
    },
    "thread/turns/list": (p) => {
      const newest = [...turnsOf(p.threadId)].reverse();
      const from = Number(p.cursor ?? 0);
      const to = from + Number(p.limit ?? 25);
      return { data: newest.slice(from, to), nextCursor: to < newest.length ? String(to) : null };
    },
    "turn/start": (p) => {
      const active = running(p.threadId);
      if (active) user(p.threadId, textOf(p), p.clientUserMessageId);
      return { turn: active ?? run(p.threadId, textOf(p), p.clientUserMessageId) };
    },
    "turn/steer": (p) => {
      if (running(p.threadId)?.id !== p.expectedTurnId) throw new Error("no active turn to steer");
      user(p.threadId, textOf(p), p.clientUserMessageId);
      return { turnId: p.expectedTurnId };
    },
    "turn/interrupt": (p) => {
      if (running(p.threadId)?.id !== p.turnId) throw new Error("no active turn");
      setTimeout(() => end(p.threadId, "interrupted"), 5);
      return {};
    },
  };

  // By name from its folder: the system takes no socket path over 104 bytes, and temp folders are long.
  const back = process.cwd();
  process.chdir(dirname(socket));
  const server = Bun.serve<{ follows: Set<string> }>({
    unix: basename(socket),
    fetch: (req, s) =>
      s.upgrade(req, { data: { follows: new Set<string>() } }) ? undefined : new Response("", { status: 400 }),
    websocket: {
      open: (ws) => void clients.add(ws),
      close: (ws) => void clients.delete(ws),
      message(ws, raw) {
        const m = JSON.parse(String(raw)) as { id?: number; method: string; params?: Params; result?: unknown };
        if (m.id === undefined) return;
        if (m.method === undefined) {
          replies.push({ id: m.id, result: m.result });
          say("serverRequest/resolved", { requestId: m.id });
          return;
        }
        const params = m.params ?? ({} as Params);
        calls.push({ method: m.method, params });
        const { id, method } = m;
        try {
          const answer = answers.get(method) ?? own[method];
          if (!answer) throw new Error(`unknown method ${method}`);
          // The client that opens or resumes a conversation follows it from then on.
          if (method === "thread/resume" && threads.get(params.threadId)?.preview) ws.data.follows.add(params.threadId);
          const result = answer(params);
          if (method === "thread/start") ws.data.follows.add((result as { thread: FakeThread }).thread.id);
          if (result !== undefined) ws.send(JSON.stringify({ id, result }));
          // Whoever resumes it, and though it was loaded already: everybody hears of its goal.
          if (method === "thread/resume") {
            for (let i = 0; i < 2; i++) say("thread/goal/cleared", { threadId: params.threadId });
          }
        } catch (err) {
          ws.send(JSON.stringify({ id, error: { code: -32600, message: (err as Error).message } }));
        }
      },
    },
  });
  process.chdir(back);

  return {
    calls,
    answers,
    replies,
    threads,
    say,
    status,
    open,
    begin,
    item,
    finishItem,
    user,
    end,
    /** What the method does without a test's answer. */
    own,
    /** Every connection breaks; the server goes on. */
    hangUp: () => {
      for (const c of clients) c.terminate();
    },
    clients: () => clients.size,
    stop: () => server.stop(true),
  };
}

export type FakeCodexServer = ReturnType<typeof fakeCodexServer>;
