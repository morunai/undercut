/**
 * One running Codex, followed: the daemon as the second client of the thread's server, beside the terminal.
 *
 * - What Codex does goes to the hook ingest as the events Claude Code's hooks would send, so that status, titles,
 *   unread, exports and branch tracking are the same code; the conversation goes to a transcript file (history.ts).
 * - Prompts and Stop are calls to the server. What the user is typing in the terminal stays as it is.
 *
 * There is one way into a conversation, `join`: subscribe, write what the file lacks, then take the status from Codex
 * and not from memory. It is used for a new conversation, after a restart of the daemon in the middle of a turn, after a
 * lost connection, and whenever the two do not agree. What the server says meanwhile waits until it is done.
 *
 * Several conversations live on one server: agents of agents, hidden ones (Codex names a conversation with one), and
 * what was open before `/new`. The thread is the one the terminal shows, which is the last one that began or got busy.
 */
import { randomUUID } from "node:crypto";
import type { HookEventName, PromptDelivery, PromptWhileWorking, ThreadActivity, ThreadStatus } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, EventBus, HookIngest, Store, ThreadService } from "../interfaces";
import { sanitizePaste } from "../tmux/text";
import { DAEMON_VERSION } from "../version";
import { CodexHistory } from "./history";
import { CodexRpc, RpcLost, RpcRefused, type ServerMessage } from "./rpc";
import {
  bareCommand,
  type CodexItem,
  type CodexTurn,
  callsOf,
  endLines,
  failureOf,
  type Line,
  linesOf,
  promptOf,
  replyOf,
} from "./translate";

export type LinkActivity = Omit<ThreadActivity, "threadId" | "updatedAt">;

export interface CodexLinkDeps {
  threadId: string;
  socket: string;
  /** When its server was started (epoch ms): what is older was told before. */
  since: number;
  /** The thread's window is there. Without it the server only finishes its turn: that is history, not status. */
  open(): boolean;
  /** The terminal has connected. The first client names the program in Codex's requests, and that is not ccx. */
  terminal(): Promise<boolean>;
  ccxHome: string;
  store: Pick<Store, "getThread" | "getSession" | "updateThread">;
  threads: Pick<ThreadService, "setStatus">;
  hooks: Pick<HookIngest, "ingest">;
  bus: Pick<EventBus, "publish">;
  clock: Clock;
  /** Cards of the thread that apps can answer. */
  pendingPermissions?: (threadId: string) => number;
  /** The working line of the thread; undefined: none. */
  activity?: (threadId: string, activity: LinkActivity | undefined) => void;
  times?: Partial<typeof TIMES>;
  log?: (message: string, err?: unknown) => void;
}

/** Milliseconds. */
const TIMES = {
  /** Between looks for the terminal, and how long to wait for it. */
  terminal: 300,
  terminalMax: 15_000,
  /** No conversation this long after connecting: the terminal asks something first (the folder, a model, to sign in). */
  question: 3000,
  /** Codex waits for an answer nobody made a card for. */
  waiting: 1000,
  /** Idle without a word that the turn is over. */
  over: 1000,
  /** A look whether both still agree, while a turn runs. */
  check: 15_000,
  /** The first pause before connecting again; it doubles up to `retryMax`. */
  retry: 500,
  retryMax: 5000,
  /** Without a connection this long: the user is told. */
  lost: 20_000,
  /** How long until a turn that runs is among the others. */
  listed: 2000,
  /** How long a prompt waits for Codex to be ready, a stop for its end, and an unanswered message to show up. */
  ready: 10_000,
  stop: 10_000,
  arrival: 5000,
};

interface CodexThread {
  id: string;
  parentThreadId?: string | null;
  forkedFromId?: string | null;
  ephemeral?: boolean;
  preview?: string;
  name?: string | null;
  cwd?: string;
  /** Seconds. */
  createdAt?: number;
  updatedAt?: number;
  status?: { type: string; activeFlags?: string[] };
}

interface Turn {
  id: string;
  at: number;
  /** The daemon knows of it: its prompt was submitted. */
  told: boolean;
  reply?: string;
  plan?: string;
}

const TURNS_PER_PAGE = 10;
const isRoot = (t: CodexThread): boolean => !t.ephemeral && !t.parentThreadId;
const asks = (s: CodexThread["status"]): boolean => s?.type === "active" && (s.activeFlags ?? []).length > 0;
/** After `/new` the old conversation stays loaded. */
const recency = (t: CodexThread): number =>
  t.status?.type === "active" ? Number.POSITIVE_INFINITY : Math.max(t.createdAt ?? 0, t.updatedAt ?? 0);

export class CodexLink {
  private readonly t: typeof TIMES;
  private rpc: CodexRpc | undefined;
  private hangUp: (() => void) | undefined;
  private closed = false;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private checks: ReturnType<typeof setInterval> | undefined;

  /** What came in while a conversation is joined, and the joins under way. */
  private held: ServerMessage[] | undefined;
  private joins = 0;
  private joining: Promise<void> = Promise.resolve();

  private root: string | undefined;
  private history: CodexHistory | undefined;
  /** Its turns are told to this client. A conversation without a message cannot be subscribed to yet. */
  private subscribed = false;
  private unloaded = false;
  private readonly roots = new Map<string, boolean>();

  private turn: Turn | undefined;
  private readonly over = new Set<string>();
  /** Replies being written that were seen from their first word. */
  private readonly writing = new Map<string, { text: string; parts: number }>();
  private tokens = { all: 0, before: 0 };

  /** Conversations that wait for an answer, the server's open requests, and what the user was told about them. */
  private readonly waiting = new Set<string>();
  private readonly requests = new Map<string | number, { threadId: string; text: string; toolName?: string }>();
  private asked: string | undefined;

  constructor(private readonly deps: CodexLinkDeps) {
    this.t = { ...TIMES, ...deps.times };
  }

  start(): void {
    this.unreached();
    this.checks = setInterval(() => void this.check().catch(() => {}), this.t.check);
    this.checks.unref?.();
    void this.run();
  }

  /** Codex itself goes on. */
  close(): void {
    this.closed = true;
    clearInterval(this.checks);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.rpc?.close();
    this.hangUp?.();
  }

  /** Closes, as there is nothing to follow any more. A terminal that is still there a moment later has lost it too. */
  serverGone(): void {
    this.close();
    const t = setTimeout(() => {
      this.ask("Codex's server ended; quit Codex in its terminal and open the thread again");
      this.deps.activity?.(this.deps.threadId, undefined);
    }, this.t.waiting);
    t.unref?.();
  }

  // -- connection -------------------------------------------------------------------------------

  private async run(): Promise<void> {
    const until = Date.now() + this.t.terminalMax;
    while (!this.closed && Date.now() < until && !(await this.deps.terminal().catch(() => false))) {
      await Bun.sleep(this.t.terminal);
    }
    for (let pause = this.t.retry; !this.closed; pause = Math.min(pause * 2, this.t.retryMax)) {
      const from = Date.now();
      try {
        await this.connected();
      } catch (err) {
        if (!this.closed) this.deps.log?.(`Codex of ${this.deps.threadId} not reached`, err);
      }
      if (this.closed) return;
      if (Date.now() - from > this.t.retryMax) pause = this.t.retry;
      await Bun.sleep(pause);
    }
  }

  /** From connecting to the end of the connection. */
  private async connected(): Promise<void> {
    const ended = new Promise<void>((resolve) => {
      this.hangUp = resolve;
    });
    this.held = [];
    let followed = false;
    const rpc = await CodexRpc.connect(this.deps.socket, {
      message: (m) => this.take(m),
      close: () => this.hangUp?.(),
    });
    try {
      if (this.closed) return;
      await rpc.call("initialize", {
        clientInfo: { name: "undercut", title: "Undercut", version: DAEMON_VERSION },
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");
      this.rpc = rpc;
      const { data } = await rpc.call<{ data?: string[] }>("thread/loaded/list", {});
      const threads = await Promise.all((data ?? []).map((id) => this.read(id)));
      this.waiting.clear();
      this.requests.clear(); // those still open are sent again
      for (const t of threads) if (asks(t.status)) this.waiting.add(t.id);
      const shown = threads.filter(isRoot).sort((a, b) => recency(b) - recency(a))[0];
      if (shown) await this.join(shown.id);
      else {
        this.after("question", this.t.question, () => void this.startQuestion().catch(() => {}));
        this.release();
      }
      this.stop("lost");
      followed = true;
      await ended;
    } finally {
      this.rpc = undefined;
      rpc.close();
      this.subscribed = false;
      // Text that comes from now on is missed: what was seen so far would have a hole.
      this.writing.clear();
      if (followed) this.unreached();
    }
  }

  /** From now on until it is followed (again). */
  private unreached(): void {
    this.after("lost", this.t.lost, () => this.ask("Undercut cannot follow this Codex; use its terminal"));
  }

  private async call<T>(method: string, params: object, timeoutMs?: number): Promise<T> {
    if (!this.rpc) throw new RpcLost("not connected to Codex");
    return this.rpc.call<T>(method, params, timeoutMs);
  }

  private async read(id: string): Promise<CodexThread> {
    const { thread } = await this.call<{ thread: CodexThread }>("thread/read", { threadId: id });
    this.roots.set(id, isRoot(thread));
    return thread;
  }

  private take(m: ServerMessage): void {
    if (this.held) {
      this.held.push(m);
      return;
    }
    try {
      this.handle(m);
    } catch (err) {
      this.deps.log?.(`${m.method} of Codex not understood`, err);
    }
  }

  private release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const m of held) this.take(m); // one of them may begin another join
  }

  // -- joining a conversation --------------------------------------------------------------------

  /** `again`: Codex took back a part of it, so the file is written anew. */
  private join(id: string, again = false): Promise<void> {
    this.held ??= [];
    this.joins++;
    const work = this.joining
      .then(() => this.enter(id, again))
      .finally(() => {
        if (--this.joins === 0) this.release();
      });
    this.joining = work.catch((err) => {
      if (this.closed) return;
      this.deps.log?.(`conversation ${id} of Codex not joined`, err);
      this.hangUp?.();
    });
    return work;
  }

  private async enter(id: string, again: boolean): Promise<void> {
    const { thread, subscribed } = await this.subscribe(id);
    this.subscribed = subscribed;
    this.unloaded = false;
    this.bind(thread);
    if (again && !subscribed) this.rewrite([]); // taken back to its beginning
    let newest: CodexTurn | undefined;
    const added = new Set<string>();
    let active = thread.status?.type === "active";
    for (const until = Date.now() + this.t.listed; subscribed; await Bun.sleep(100)) {
      newest = await this.catchUp(again, added);
      // A turn that has just begun is listed a moment later, and so is its first message, which is not told again.
      if (!active || (newest?.status === "inProgress" && newest.items?.length) || Date.now() > until) break;
      active = (await this.read(id)).status?.type === "active";
    }
    if (thread.name) this.history?.title(thread.name);
    this.flags(id, thread.status);
    if (!active || newest?.status === "inProgress") this.settle(newest, added);
    // Busy with something that is no turn in its list: the end of it is told all the same.
    else if (this.deps.store.getThread(this.deps.threadId)?.status !== "done") this.setStatus("working");
  }

  private async subscribe(id: string): Promise<{ thread: CodexThread; subscribed: boolean }> {
    for (const until = Date.now() + this.t.arrival; ; await Bun.sleep(50)) {
      try {
        const { thread } = await this.call<{ thread: CodexThread }>("thread/resume", {
          threadId: id,
          excludeTurns: true,
        });
        this.roots.set(id, isRoot(thread));
        return { thread, subscribed: true };
      } catch (err) {
        if (!(err instanceof RpcRefused)) throw err;
        const thread = await this.read(id);
        // Nothing was said yet, so Codex has no file of it: its first turn tells when to come back.
        if (thread.status?.type !== "active" && !thread.preview) return { thread, subscribed: false };
        if (Date.now() > until) throw err;
      }
    }
  }

  /** The thread's conversation is this one from now on. */
  private bind(thread: CodexThread): void {
    const { threadId, store, ccxHome } = this.deps;
    this.stop("question");
    if (this.asked !== undefined && this.waiting.size === 0) this.setStatus("idle");
    if (this.root !== thread.id) {
      this.turn = undefined;
      this.writing.clear();
      this.tokens = { all: 0, before: 0 };
    }
    this.root = thread.id;
    const row = store.getThread(threadId);
    if (this.history?.sessionId !== thread.id) {
      this.history = new CodexHistory(ccxHome, thread.id, thread.cwd ?? row?.cwd ?? "");
    }
    if (!row) return;
    const known = store.getSession(thread.id);
    const here = row.activeSessionId === thread.id && known?.endedAt === undefined;
    if (!here || row.status === "exited" || row.status === "dormant") {
      const fresh = !known && (thread.createdAt ?? 0) * 1000 >= this.deps.since - 2000;
      const source = !fresh ? "resume" : thread.forkedFromId ? "fork" : row.activeSessionId ? "clear" : "startup";
      const old = row.activeSessionId === thread.id ? undefined : store.getSession(row.activeSessionId ?? "");
      if (old && old.endedAt === undefined) {
        this.tell("SessionEnd", { session_id: old.id, reason: source === "clear" ? "clear" : "resume" });
      }
      this.tell("SessionStart", { source });
    }
  }

  /** Writes what the file lacks and returns the newest turn. `added` gets the turns that had something new. */
  private async catchUp(again: boolean, added: Set<string>): Promise<CodexTurn | undefined> {
    const history = this.history as CodexHistory;
    const turns: { turn: CodexTurn; lines: Line[] }[] = [];
    let cursor: string | null | undefined;
    // From the newest back to one that is there already.
    for (let known = false; !known; ) {
      const page = await this.call<{ data?: CodexTurn[]; nextCursor?: string | null }>(
        "thread/turns/list",
        {
          threadId: this.root,
          itemsView: "full",
          sortDirection: "desc",
          limit: TURNS_PER_PAGE,
          ...(cursor ? { cursor } : {}),
        },
        30_000,
      );
      for (const turn of page.data ?? []) {
        const lines = [...(turn.items ?? []).flatMap((item) => linesOf(item)), ...endLines(turn)];
        turns.unshift({ turn, lines });
        known = !again && turn.status !== "inProgress" && lines.length > 0 && lines.every((l) => history.has(l.uuid));
        if (known) break;
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    if (again) this.rewrite(turns.flatMap((t) => t.lines));
    else for (const { turn, lines } of turns) if (history.add(lines)) added.add(turn.id);
    for (const { turn } of turns.slice(0, -1)) this.over.add(turn.id);
    return turns.at(-1)?.turn;
  }

  private rewrite(lines: readonly Line[]): void {
    const { threadId, bus } = this.deps;
    const sessionId = this.history?.sessionId ?? "";
    this.history?.replace(lines);
    // Clients have lines that are gone.
    bus.publish("transcript.appended", { threadId, sessionId, messages: [], omitted: true }, threadId);
  }

  /** The thread's status from Codex's newest turn. One that began or ended unseen is told like any other. */
  private settle(newest: CodexTurn | undefined, added: ReadonlySet<string>): void {
    const status = this.deps.store.getThread(this.deps.threadId)?.status;
    const unseen = newest !== undefined && added.has(newest.id) && !this.over.has(newest.id);
    if (newest?.status === "inProgress") {
      if (this.turn?.id !== newest.id) this.begin(newest);
      if (unseen && !this.turn?.told) this.prompted(newest);
      else if (status !== "done" && status !== "working" && this.waiting.size === 0) this.setStatus("working");
      // Else its first message is still to come.
      if (this.turn && newest.items?.length) this.turn.told = true;
      return;
    }
    const recent = ((newest?.completedAt ?? newest?.startedAt ?? 0) + 1) * 1000 >= this.deps.since;
    if (newest && this.turn) this.finish(newest);
    else if (newest && recent && unseen) {
      this.begin(newest);
      this.prompted(newest);
      this.finish(newest);
    } else if (newest && recent && status === "working") this.finish(newest);
    if (newest) this.over.add(newest.id);
    this.turn = undefined;
    const now = this.deps.store.getThread(this.deps.threadId)?.status;
    if (now === "working" || (now === "needs_input" && this.waiting.size === 0)) this.setStatus("idle");
  }

  private prompted(turn: CodexTurn): void {
    const first = turn.items?.find((i) => i.type === "userMessage");
    if (first) this.tell("UserPromptSubmit", { prompt: promptOf(first) });
    else this.setStatus("working");
    if (this.turn) this.turn.told = true;
  }

  /** Whether Codex and the thread still agree, for the end of a turn that got lost. */
  private async check(): Promise<void> {
    const { root } = this;
    if (!root || !this.rpc || this.held) return;
    const working = this.deps.store.getThread(this.deps.threadId)?.status === "working";
    if (!this.turn && !working) return;
    const active = (await this.read(root)).status?.type === "active";
    if ((active !== (this.turn !== undefined) || (working && !active)) && root === this.root) this.recheck();
  }

  recheck(): void {
    if (this.root && this.rpc) void this.join(this.root).catch(() => {});
  }

  // -- what Codex says ---------------------------------------------------------------------------

  private handle(m: ServerMessage): void {
    const p = m.params;
    const of = typeof p.threadId === "string" ? p.threadId : "";
    if (m.id !== undefined) {
      // Not answered, not even with an error: the terminal answers.
      this.requests.set(m.id, { threadId: of, ...questionOf(m) });
      return;
    }
    switch (m.method) {
      case "thread/started": {
        const thread = p.thread as CodexThread;
        this.roots.set(thread.id, isRoot(thread));
        if (isRoot(thread) && thread.id !== this.root) void this.join(thread.id).catch(() => {});
        return;
      }
      case "thread/status/changed":
        this.statusOf(of, p.status as CodexThread["status"]);
        return;
      case "thread/closed":
        this.flags(of, undefined);
        return;
      case "serverRequest/resolved":
        this.requests.delete(p.requestId as string | number);
        return;
    }
    // Agents have turns of their own, and what was open before may still be busy.
    if (of !== this.root || !this.history) return;
    switch (m.method) {
      case "turn/started":
        this.begin(p.turn as CodexTurn);
        return;
      case "item/started":
        // The turn began before this client could be told.
        if (!this.turn) this.begin({ id: String(p.turnId), status: "inProgress" });
        this.itemStarted(p.item as CodexItem);
        return;
      case "item/agentMessage/delta":
        this.written(String(p.itemId), String(p.delta ?? ""));
        return;
      case "item/completed":
        this.itemCompleted(p.item as CodexItem);
        return;
      case "turn/completed":
        this.finish(p.turn as CodexTurn);
        return;
      case "error":
        // Codex tries again by itself: no failure yet.
        if (p.willRetry === true) this.show("Reconnecting");
        return;
      case "thread/tokenUsage/updated": {
        const usage = p.tokenUsage as { total?: { outputTokens?: number }; last?: { outputTokens?: number } };
        const all = usage.total?.outputTokens ?? 0;
        if (this.tokens.all === 0) this.tokens.before = all - (usage.last?.outputTokens ?? 0);
        this.tokens.all = all;
        this.show();
        return;
      }
      case "thread/name/updated":
        this.history.title(String(p.threadName ?? ""));
        return;
      case "thread/reverted":
        void this.join(this.root, true).catch(() => {});
        return;
    }
  }

  private statusOf(id: string, status: CodexThread["status"]): void {
    this.flags(id, status);
    const active = status?.type === "active";
    if (id === this.root) {
      if (status?.type === "notLoaded") this.unloaded = true;
      else if (this.unloaded || (active && !this.subscribed)) void this.join(id).catch(() => {});
      else if (!active && this.turn) {
        const { id: turn } = this.turn;
        this.after("over", this.t.over, () => {
          if (this.turn?.id === turn) this.recheck();
        });
      }
      return;
    }
    const root = this.roots.get(id);
    if (root === undefined) {
      // `/resume` in the terminal says no more than this.
      void this.read(id)
        .then((t) => (isRoot(t) && id !== this.root ? this.join(id) : undefined))
        .catch(() => {});
    } else if (root && active) void this.join(id).catch(() => {});
  }

  private begin(turn: CodexTurn): void {
    if (this.over.has(turn.id) || this.turn?.id === turn.id) return;
    this.turn = { id: turn.id, at: turn.startedAt ? turn.startedAt * 1000 : this.deps.clock.now(), told: false };
    this.writing.clear();
    this.tokens.before = this.tokens.all;
    this.show();
  }

  private itemStarted(item: CodexItem): void {
    if (item.type === "userMessage") {
      this.said(item);
      return;
    }
    this.show();
    // A turn nobody asked for in words: `/compact`, `!command`.
    if (this.turn && !this.turn.told) {
      this.turn.told = true;
      this.setStatus("working");
    }
    if (item.type === "agentMessage") {
      this.writing.set(item.id, { text: "", parts: 0 });
      return;
    }
    this.history?.add(linesOf(item, false));
    for (const c of callsOf(item)) {
      this.tell("PreToolUse", { tool_name: c.name, tool_input: c.input, tool_use_id: c.id });
    }
  }

  /** The first message of a turn began it; others were sent into it. */
  private said(item: CodexItem): void {
    this.history?.add(linesOf(item));
    if (!this.turn || this.turn.told) return;
    this.turn.told = true;
    this.tell("UserPromptSubmit", { prompt: promptOf(item) });
  }

  private written(id: string, delta: string): void {
    const w = this.writing.get(id);
    if (!w) return;
    if (w.parts === 0) this.show();
    w.text += delta;
    this.tell("MessageDisplay", { message_id: id, index: w.parts++, delta, final: false });
  }

  private itemCompleted(item: CodexItem): void {
    if (item.type === "userMessage") {
      this.said(item);
      return;
    }
    const w = this.writing.get(item.id);
    this.writing.delete(item.id);
    if (w && w.parts > 0) this.tell("MessageDisplay", { message_id: item.id, index: w.parts, delta: "", final: true });
    this.history?.add(linesOf(item));
    if (this.turn && item.type === "agentMessage") this.turn.reply = replyOf(item);
    if (this.turn && item.type === "plan") this.turn.plan = String(item.text ?? "");
    for (const c of callsOf(item)) {
      this.tell("PostToolUse", { tool_name: c.name, tool_input: c.input, tool_use_id: c.id });
    }
  }

  private finish(turn: CodexTurn): void {
    if (this.over.has(turn.id)) return;
    this.over.add(turn.id);
    this.stop("over");
    const mine = this.turn;
    this.turn = undefined;
    const lines = endLines(turn);
    // Codex forgets a reply that was cut off.
    if (lines.length > 0) {
      for (const [id, { text }] of this.writing) {
        if (text) this.history?.add(linesOf({ type: "agentMessage", id, text, completedAtMs: lines[0]?.at ?? null }));
      }
    }
    this.writing.clear();
    this.history?.add(lines);

    const started = mine?.at ?? (turn.startedAt ?? 0) * 1000;
    const seconds = Math.max(0, Math.round(((turn.completedAt ?? 0) * 1000 - started) / 1000));
    const text = `Worked for ${seconds}s`;
    this.deps.activity?.(this.deps.threadId, { state: "done", glyph: "•", verb: "Worked", elapsedSec: seconds, text });
    if (turn.status === "failed") {
      const { error, text } = failureOf(turn);
      this.tell("StopFailure", { error, last_assistant_message: text });
    } else {
      const last = turn.items?.findLast((i) => i.type === "agentMessage");
      const reply = mine?.reply ?? (last ? replyOf(last) : mine?.plan);
      this.tell("Stop", turn.status === "completed" && reply ? { last_assistant_message: reply } : {});
    }
    // An agent of its own may still ask something.
    if (this.waiting.size > 0) this.awaitAnswer();
  }

  // -- waiting for the user ----------------------------------------------------------------------

  private flags(id: string, status: CodexThread["status"]): void {
    if (asks(status)) this.waiting.add(id);
    else this.waiting.delete(id);
    if (this.waiting.size > 0) {
      this.awaitAnswer();
      return;
    }
    this.stop("waiting");
    if (this.asked === undefined || !this.root) return;
    this.setStatus(this.turn ? "working" : "idle");
    this.show();
  }

  private awaitAnswer(): void {
    this.after("waiting", this.t.waiting, () => {
      if ((this.deps.pendingPermissions?.(this.deps.threadId) ?? 0) > 0) return;
      const request = [...this.requests.values()].find((r) => this.waiting.has(r.threadId));
      this.ask(request?.text ?? "Codex is waiting for an answer", request?.toolName);
      this.deps.activity?.(this.deps.threadId, undefined);
    });
  }

  private async startQuestion(): Promise<void> {
    if (this.root || !this.rpc) return;
    const a = await this.call<{ account?: unknown; requiresOpenaiAuth?: boolean }>("account/read", {}).catch(() => ({
      account: undefined,
      requiresOpenaiAuth: false,
    }));
    if (this.root) return;
    this.ask(
      a.requiresOpenaiAuth && !a.account
        ? "Sign in to Codex in its terminal"
        : "Codex is asking something in its terminal",
    );
  }

  /** Something only the terminal can answer. */
  private ask(text: string, toolName?: string): void {
    const { threadId, store, bus, clock } = this.deps;
    const row = store.getThread(threadId);
    if (!row || !this.deps.open()) return;
    this.asked = text;
    this.setStatus("needs_input", true);
    const pendingInput = { kind: "terminal" as const, text, since: clock.now(), ...(toolName ? { toolName } : {}) };
    bus.publish("thread.updated", { thread: store.updateThread(threadId, { pendingInput }) }, threadId);
  }

  private setStatus(status: ThreadStatus, asking = false): void {
    const { threadId, store, bus, threads } = this.deps;
    const row = store.getThread(threadId);
    if (!row || !this.deps.open()) return;
    if (!asking) {
      this.asked = undefined;
      if (row.pendingInput) {
        bus.publish("thread.updated", { thread: store.updateThread(threadId, { pendingInput: null }) }, threadId);
      }
    }
    if (row.status !== status) threads.setStatus(threadId, status);
  }

  // -- to the daemon -----------------------------------------------------------------------------

  /** As a hook of Claude Code would. */
  private tell(hookEvent: HookEventName, payload: Record<string, unknown>): void {
    const { history, deps } = this;
    if (!history || !deps.open()) return;
    const place = { session_id: history.sessionId, transcript_path: history.path, cwd: this.cwd() };
    deps.hooks
      .ingest(
        { hookEvent, threadId: deps.threadId, payload: { ...place, hook_event_name: hookEvent, ...payload } },
        { receivedAt: deps.clock.now(), agent: "codex" },
      )
      .catch((err) => deps.log?.(`${hookEvent} of Codex not taken`, err));
  }

  private cwd(): string | undefined {
    return this.deps.store.getThread(this.deps.threadId)?.cwd;
  }

  private show(verb = "Working"): void {
    if (!this.turn || this.waiting.size > 0) return;
    const { at } = this.turn;
    const elapsedSec = Math.max(0, Math.round((this.deps.clock.now() - at) / 1000));
    const tokens = this.tokens.all - this.tokens.before;
    this.deps.activity?.(this.deps.threadId, {
      state: "working",
      glyph: "•",
      verb,
      startedAt: at,
      elapsedSec,
      ...(tokens > 0 ? { tokens, tokensDirection: "down" as const } : {}),
      text: `${verb}… (${elapsedSec}s)`,
    });
  }

  // -- prompts and Stop --------------------------------------------------------------------------

  /** It is known what Codex does right now. */
  get following(): boolean {
    return this.rpc !== undefined && this.root !== undefined && !this.held;
  }

  /** Codex takes prompts. Refuses with what is in the way. */
  async ready(whileWorking?: PromptWhileWorking): Promise<void> {
    await this.until(() => this.following || this.asked !== undefined, this.t.ready);
    if (this.asked !== undefined || this.waiting.size > 0) {
      throw new CcxError("conflict", "Codex is waiting for an answer in its terminal; answer it there first.");
    }
    if (!this.following) throw new CcxError("conflict", "Codex is not ready for a prompt yet; try again in a moment.");
    if (this.turn && whileWorking === undefined) {
      throw new CcxError("conflict", `thread ${this.deps.threadId} is working; prompts are accepted when idle`);
    }
  }

  async prompt(raw: string, whileWorking?: PromptWhileWorking): Promise<PromptDelivery> {
    const text = sanitizePaste(raw);
    if (text.trim() === "") throw new CcxError("bad_request", "prompt is empty");
    await this.ready(whileWorking);
    if (this.turn && whileWorking === "interrupt" && !(await this.interrupt())) {
      throw new CcxError("conflict", "Codex did not stop its turn; the prompt was not sent.");
    }
    const id = randomUUID();
    const message = {
      threadId: this.root,
      clientUserMessageId: id,
      input: [{ type: "text", text, text_elements: [] }],
    };
    try {
      if (this.turn) {
        try {
          await this.steer({ ...message, expectedTurnId: this.turn.id }, id);
          return "queued";
        } catch (err) {
          if (!(err instanceof RpcRefused)) throw err;
          // The turn ended just now: it begins the next one.
        }
      }
      try {
        await this.call("turn/start", message);
      } catch (err) {
        if (!(err instanceof RpcLost)) throw err;
        await this.ready("queue");
        if (!(await this.arrived(id))) await this.call("turn/start", message);
      }
      return "submitted";
    } catch (err) {
      if (err instanceof CcxError) throw err;
      throw new CcxError("conflict", `Codex did not take the prompt: ${(err as Error).message}`, { cause: err });
    }
  }

  /** Into the running turn; Codex reads it at its next step. */
  private async steer(params: object, id: string): Promise<void> {
    try {
      await this.call("turn/steer", params);
    } catch (err) {
      if (!(err instanceof RpcLost)) throw err;
      // It only shows once it is read, so not being there proves nothing while the turn runs.
      await this.ready("queue");
      for (const until = Date.now() + this.t.arrival; ; await Bun.sleep(250)) {
        if (await this.arrived(id)) return;
        if (!this.turn) throw new RpcRefused("the turn ended");
        if (Date.now() > until) throw new Error("no confirmation came; look in its terminal before you send it again");
      }
    }
  }

  private async arrived(id: string): Promise<boolean> {
    const { data } = await this.call<{ data?: CodexTurn[] }>("thread/turns/list", {
      threadId: this.root,
      itemsView: "full",
      sortDirection: "desc",
      limit: 2,
    });
    return (data ?? []).some((t) => t.items?.some((i) => i.type === "userMessage" && i.clientId === id));
  }

  /** Stops the turn, if there is one. True once Codex has said that it is over. */
  async interrupt(waitMs = this.t.stop): Promise<boolean> {
    const unreached = new CcxError("conflict", "Codex cannot be reached now; stop it in its terminal.");
    if (!(await this.until(() => this.following || this.asked !== undefined, waitMs))) throw unreached;
    const { turn } = this;
    if (!turn) return true;
    try {
      await this.call("turn/interrupt", { threadId: this.root, turnId: turn.id }, waitMs);
    } catch (err) {
      if (err instanceof RpcRefused)
        this.recheck(); // it ended by itself
      else throw unreached;
    }
    return this.until(() => this.turn?.id !== turn.id, waitMs);
  }

  // -- timers ------------------------------------------------------------------------------------

  private async until(cond: () => boolean, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; !cond(); await Bun.sleep(20)) {
      if (this.closed || Date.now() > end) return false;
    }
    return true;
  }

  private after(name: string, ms: number, run: () => void): void {
    this.stop(name);
    if (this.closed) return;
    const t = setTimeout(() => {
      this.timers.delete(name);
      run();
    }, ms);
    t.unref?.();
    this.timers.set(name, t);
  }

  private stop(name: string): void {
    clearTimeout(this.timers.get(name));
    this.timers.delete(name);
  }
}

/** What a request of the server's asks, in one line. */
function questionOf(m: ServerMessage): { text: string; toolName?: string } {
  const p = m.params;
  switch (m.method) {
    case "item/commandExecution/requestApproval":
      return { text: `Bash: ${bareCommand(String(p.command ?? "")).split("\n")[0]}`.slice(0, 200), toolName: "Bash" };
    case "item/fileChange/requestApproval":
      return { text: "Codex asks to change files", toolName: "Edit" };
    case "item/tool/requestUserInput": {
      const first = (p.questions as { question?: string }[] | undefined)?.[0]?.question;
      return { text: (first ?? "Codex asks a question").slice(0, 200) };
    }
    case "mcpServer/elicitation/request":
      return { text: String(p.message ?? "A tool asks a question").slice(0, 200) };
    default:
      return { text: "Codex is waiting for an answer" };
  }
}
