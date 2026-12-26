/**
 * One running Codex, followed: the daemon as the second client of the thread's server, beside the terminal.
 *
 * - What Codex does goes to the hook ingest as the events Claude Code's hooks would send, so that status, titles,
 *   unread, exports and branch tracking are the same code; the conversation goes to a transcript file (history.ts).
 * - What Codex asks becomes a card for the apps (ask.ts). The terminal asks the same; the first answer counts, and the
 *   server tells the other side.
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
import type {
  AgentLimit,
  ClaudeModel,
  HookEventName,
  PermissionHookDecision,
  PromptDelivery,
  PromptWhileWorking,
  ThreadActivity,
  ThreadStatus,
} from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, EventBus, HookIngest, Store, ThreadService } from "../interfaces";
import { sanitizePaste } from "../tmux/text";
import { DAEMON_VERSION } from "../version";
import { type Card, cardOf, questionOf } from "./ask";
import { CodexHistory } from "./history";
import { type CodexModel, effortsOf, mergeLimits, modelRow, type RateLimits, statuslineOf } from "./models";
import { CodexRpc, RpcLost, RpcRefused, type ServerMessage } from "./rpc";
import {
  type CodexItem,
  type CodexTurn,
  callsOf,
  endLines,
  failureOf,
  type Line,
  linesOf,
  promptOf,
  questionLines,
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
  /** It was started with a prompt, which the terminal sends once it is ready. */
  prompted?: boolean;
  /** The terminal has connected. The first client names the program in Codex's requests, and that is not ccx. */
  terminal(): Promise<boolean>;
  ccxHome: string;
  store: Pick<Store, "getThread" | "getSession" | "updateThread" | "getStatusline">;
  threads: Pick<ThreadService, "setStatus">;
  hooks: Pick<HookIngest, "ingest">;
  bus: Pick<EventBus, "publish">;
  clock: Clock;
  /** Cards of the thread that apps can answer. Absent: there are none. */
  pendingPermissions?: (threadId: string) => number;
  /** The terminal's own question under a finished plan (screen.ts codexPlanBox): it is there, and Esc to it. */
  planBox?: { shown(): Promise<boolean>; dismiss(): Promise<void> };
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
  /** What the server says to everybody because this client resumed a conversation. */
  echo: 300,
  /** Idle without a word that the turn is over. */
  over: 1000,
  /** How long the terminal may take to ask about a plan, or to stop asking; and between looks whether it still does. */
  planBox: 1500,
  planLook: 2000,
  /** A look whether both still agree, while a turn runs. */
  check: 15_000,
  /** The first pause before connecting again; it doubles up to `retryMax`. */
  retry: 500,
  retryMax: 5000,
  /** Without a connection this long: the user is told. */
  lost: 20_000,
  /** How long until a turn that runs is among the others. */
  listed: 2000,
  /**
   * How long a prompt waits for Codex to be ready and for its answer, a stop for its end, and an unanswered message to
   * show up.
   */
  ready: 10_000,
  answer: 10_000,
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
  model?: string | null;
  reasoningEffort?: string | null;
  status?: { type: string; activeFlags?: string[] };
}

/** What `thread/resume` and `thread/settings/updated` say of the settings. */
interface Settings {
  collaborationMode?: CollaborationMode | null;
  serviceTier?: string | null;
  /** Only of `thread/resume`: the newest turn, with what runs in it. */
  initialTurnsPage?: { data?: CodexTurn[] } | null;
}

interface Turn {
  id: string;
  at: number;
  /** The daemon knows of it: its prompt was submitted. */
  told: boolean;
  reply?: string;
  plan?: string;
}

/** A request of the server's. */
interface Request {
  threadId: string;
  turnId?: string;
  text: string;
  toolName?: string;
  /** Takes its card back. */
  card?: AbortController;
}

/** Why a card is taken back though its question goes on. */
const LATER = "asked again after the next connection";
/** What the terminal sends when its user says yes to a plan. */
const IMPLEMENT = "Implement the plan.";
const UNCONFIRMED = "no confirmation came; look in its terminal before you send it again";
export const SERVER_ENDED = "Codex's server ended; quit Codex in its terminal and open the thread again";
const PLAN_ASKED = "Codex asks whether to carry out its plan";
/** Codex waits for its user as long as it takes. */
const CARD_MS = 24 * 3600_000;
const TURNS_PER_PAGE = 10;
interface CollaborationMode {
  mode: string;
  settings: { model: string; reasoning_effort: string | null; developer_instructions?: string | null };
}

const isRoot = (t: CodexThread): boolean => !t.ephemeral && !t.parentThreadId;
const asks = (s: CodexThread["status"]): boolean => s?.type === "active" && (s.activeFlags ?? []).length > 0;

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
  /** When this client resumed a conversation: its goal is told then, as when the terminal opens it. */
  private readonly resumed = new Map<string, number>();

  private turn: Turn | undefined;
  private readonly over = new Set<string>();
  /** Replies being written that were seen from their first word. */
  private readonly writing = new Map<string, { text: string; parts: number }>();
  /** Queued while a reply is written: Codex would drop the reply for it. */
  private later: string[] = [];
  private sending = false;
  private tokens = { all: 0, before: 0 };

  /** Conversations that wait for an answer, the server's open requests, and what the user was told about them. */
  private readonly waiting = new Set<string>();
  private readonly requests = new Map<string | number, Request>();
  private asked: string | undefined;
  /** Changes to files that have begun, also of agents: a request to allow one only names it. */
  private readonly patches = new Map<string, CodexItem>();

  /** The mode a turn begins in, with its model and effort. */
  private mode: CollaborationMode | undefined;
  /** The same as last seen outside plan mode, which has an effort of its own. */
  private usual: CollaborationMode["settings"] | undefined;
  private tier: string | null | undefined;
  private context: { tokens: number; window?: number | null } | undefined;
  /** Of the account, as last heard; undefined: not since this link began. */
  private limits: AgentLimit[] | undefined;
  private catalog: Promise<CodexModel[]> | undefined;
  /** The prompt this Codex was started with has not begun its turn yet. */
  private expecting: boolean;

  /** The finished plan the terminal asks about; its card takes the answer here. */
  private plan: { turnId: string; card: AbortController } | undefined;

  constructor(private readonly deps: CodexLinkDeps) {
    this.t = { ...TIMES, ...deps.times };
    this.expecting = deps.prompted === true;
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
    this.dropRequests();
    this.dropPlan();
    this.rpc?.close();
    this.hangUp?.();
  }

  /** Closes, as there is nothing to follow any more. A terminal that is still there a moment later has lost it too. */
  serverGone(): void {
    this.close();
    const t = setTimeout(() => {
      this.ask(SERVER_ENDED);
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
      for (const t of threads) if (asks(t.status)) this.waiting.add(t.id);
      const shown = threads.filter(isRoot).sort((a, b) => this.recency(b) - this.recency(a))[0];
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
      this.dropRequests(); // those still open are sent again
      // Text that comes from now on is missed: what was seen so far would have a hole.
      this.writing.clear();
      if (followed) this.unreached();
    }
  }

  /** After `/new` the old conversation stays loaded. One the terminal left, and where nothing happened since, is last. */
  private recency(t: CodexThread): number {
    if (t.status?.type === "active") return Number.POSITIVE_INFINITY;
    const at = Math.max(t.createdAt ?? 0, t.updatedAt ?? 0);
    const left = this.deps.store.getSession(t.id)?.endedAt;
    return left !== undefined && left >= at * 1000 ? at - Number.MAX_SAFE_INTEGER : at;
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
    if (m.method.startsWith("thread/goal/")) {
      const at = this.resumed.get(String(m.params.threadId));
      if (at !== undefined && Date.now() - at < this.t.echo) return;
    }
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
        void this.sendLater();
      });
    this.joining = work.catch((err) => {
      if (this.closed) return;
      this.deps.log?.(`conversation ${id} of Codex not joined`, err);
      this.hangUp?.();
    });
    return work;
  }

  private async enter(id: string, again: boolean): Promise<void> {
    const { thread, subscribed, settings } = await this.subscribe(id);
    const fork = thread.forkedFromId && !this.deps.store.getSession(id);
    this.subscribed = subscribed;
    this.unloaded = false;
    this.bind(thread);
    this.configured(settings);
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
    // What it is doing right now is in no list, and what it asks about it is only named.
    for (const item of settings.initialTurnsPage?.data?.[0]?.items ?? []) {
      if (item.completedAtMs) continue;
      if (item.type === "fileChange") this.patches.set(item.id, item);
      this.history?.add(linesOf(item, false));
    }
    if (thread.name) this.history?.title(thread.name);
    // What a new fork begins with happened in the conversation it comes from.
    const before = !this.expecting || (newest?.startedAt ?? 0) < (thread.createdAt ?? 0);
    if (fork && newest && newest.status !== "inProgress" && before) this.over.add(newest.id);
    this.flags(id, thread.status);
    if (!active || newest?.status === "inProgress") this.settle(newest, added);
    // Busy with something that is no turn in its list: the end of it is told all the same.
    else if (this.deps.store.getThread(this.deps.threadId)?.status !== "done") this.setStatus("working");
  }

  private async subscribe(id: string): Promise<{ thread: CodexThread; subscribed: boolean; settings: Settings }> {
    for (const until = Date.now() + this.t.arrival; ; await Bun.sleep(50)) {
      try {
        this.resumed.set(id, Number.POSITIVE_INFINITY);
        const settings = await this.call<Settings & { thread: CodexThread }>("thread/resume", {
          threadId: id,
          excludeTurns: true,
          initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "full" },
        });
        this.roots.set(id, isRoot(settings.thread));
        this.resumed.set(id, Date.now());
        return { thread: settings.thread, subscribed: true, settings };
      } catch (err) {
        if (!(err instanceof RpcRefused)) throw err;
        const thread = await this.read(id);
        // Nothing was said yet, so Codex has no file of it: its first turn tells when to come back.
        if (thread.status?.type !== "active" && !thread.preview) {
          const { model, reasoningEffort: reasoning_effort = null } = thread;
          const mode = model ? { mode: "default", settings: { model, reasoning_effort } } : null;
          return { thread, subscribed: false, settings: { collaborationMode: mode } };
        }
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
      this.dropPlan();
      this.mode = undefined;
      this.usual = undefined;
      this.patches.clear();
      this.turn = undefined;
      this.writing.clear();
      this.tokens = { all: 0, before: 0 };
      this.context = undefined;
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
    // Its terminal is about to send the prompt: nothing to do for the user in between.
    if (this.expecting) {
      this.setStatus("working");
      // Not every prompt begins a turn (`/status`).
      this.after("expecting", this.t.ready, () => {
        this.expecting = false;
        this.recheck();
      });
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
    if (this.expecting) return;
    // Asked about already, or being looked for.
    if (this.plan && this.plan.turnId === newest?.id) return;
    const now = this.deps.store.getThread(this.deps.threadId)?.status;
    if (now === "working" || (now === "needs_input" && this.waiting.size === 0)) this.setStatus("idle");
    // The daemon was away: the terminal may still ask.
    const plan = newest?.status === "completed" ? planOf(newest) : undefined;
    if (newest && plan !== undefined) void this.planned(newest.id, plan, () => {});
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
      this.requested(m.id, m, of);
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
      case "thread/goal/cleared":
      case "thread/goal/updated":
        // All that is said when the terminal goes back to a conversation that is still loaded (`/resume`, its list of
        // agents). With a turn it is the goal of one that works, maybe in the background.
        if (!p.turnId) this.shown(of);
        return;
      case "serverRequest/resolved": {
        const id = p.requestId as string | number;
        const request = this.requests.get(id);
        this.requests.delete(id);
        request?.card?.abort();
        return;
      }
      case "account/rateLimits/updated":
        this.limits = mergeLimits(this.knownLimits(), p.rateLimits as RateLimits);
        void this.report();
        return;
      case "item/started":
      case "item/completed": {
        const item = p.item as CodexItem;
        if (item.type !== "fileChange") break;
        if (m.method === "item/started") this.patches.set(item.id, item);
        else this.patches.delete(item.id);
      }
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
        const usage = p.tokenUsage as {
          total?: { outputTokens?: number };
          last?: { outputTokens?: number; totalTokens?: number };
          modelContextWindow?: number | null;
        };
        const all = usage.total?.outputTokens ?? 0;
        if (this.tokens.all === 0) this.tokens.before = all - (usage.last?.outputTokens ?? 0);
        this.tokens.all = all;
        this.show();
        if (usage.last?.totalTokens !== undefined) {
          this.context = { tokens: usage.last.totalTokens, window: usage.modelContextWindow };
          void this.report();
        }
        return;
      }
      case "thread/name/updated":
        this.history.title(String(p.threadName ?? ""));
        return;
      case "thread/settings/updated":
        this.configured(p.threadSettings as Settings);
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
    // `/resume` in the terminal says no more than this of a conversation that was not loaded.
    if (active || !this.roots.has(id)) this.shown(id);
  }

  /** The terminal has this conversation now, unless it is one that no thread can be. */
  private shown(id: string): void {
    const root = this.roots.get(id);
    if (id === this.root || root === false) return;
    if (root) void this.join(id).catch(() => {});
    else {
      void this.read(id)
        .then((t) => (isRoot(t) && id !== this.root ? this.join(id) : undefined))
        .catch(() => {});
    }
  }

  private begin(turn: CodexTurn): void {
    if (this.over.has(turn.id) || this.turn?.id === turn.id) return;
    this.expecting = false;
    this.stop("expecting");
    this.dropPlan(); // answered in the terminal, or something else was said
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

  /** The first message of a turn began it; others were sent into it, and end a reply that is being written. */
  private said(item: CodexItem): void {
    this.keepWriting(item.completedAtMs ?? this.deps.clock.now());
    this.history?.add(linesOf(item));
    if (!this.turn || this.turn.told) return;
    this.turn.told = true;
    this.tell("UserPromptSubmit", { prompt: promptOf(item) });
  }

  /** Codex forgets a reply that is cut off. */
  private keepWriting(at: number): void {
    for (const [id, { text }] of this.writing) {
      if (text) this.history?.add(linesOf({ type: "agentMessage", id, text, completedAtMs: at }));
    }
    this.writing.clear();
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
    void this.sendLater();
  }

  private finish(turn: CodexTurn): void {
    if (this.over.has(turn.id)) return;
    this.over.add(turn.id);
    this.stop("over");
    const mine = this.turn;
    this.turn = undefined;
    const lines = endLines(turn);
    if (lines[0]) this.keepWriting(lines[0].at);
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
      const plan = mine?.plan ?? planOf(turn);
      const reply = mine?.reply ?? (last ? replyOf(last) : plan);
      const done = turn.status === "completed";
      const stop = () => this.tell("Stop", done && reply ? { last_assistant_message: reply } : {});
      if (done && plan !== undefined) void this.planned(turn.id, plan, stop);
      else stop();
    }
    // An agent of its own may still ask something.
    if (this.waiting.size > 0) this.awaitAnswer();
    void this.sendLater();
  }

  // -- waiting for the user ----------------------------------------------------------------------

  private flags(id: string, status: CodexThread["status"]): void {
    const asking = this.waiting.size > 0;
    if (asks(status)) this.waiting.add(id);
    else this.waiting.delete(id);
    if (this.waiting.size > 0) {
      this.awaitAnswer();
      return;
    }
    this.stop("waiting");
    if (!this.root) return;
    // An agent of its own was answered on a card, and its main turn is long over.
    const left = asking && !this.turn && this.deps.store.getThread(this.deps.threadId)?.status === "working";
    if (this.asked === undefined && !left) return;
    this.setStatus(this.turn ? "working" : "idle");
    this.show();
  }

  private awaitAnswer(): void {
    this.after("waiting", this.t.waiting, () => {
      if (this.waiting.size === 0) return;
      if ((this.deps.pendingPermissions?.(this.deps.threadId) ?? 0) > 0) {
        // The end of the main turn does not end what one of its agents asks.
        if (!this.turn) this.setStatus("needs_input", true);
        return;
      }
      const request = [...this.requests.values()].find((r) => this.waiting.has(r.threadId));
      this.ask(request?.text ?? "Codex is waiting for an answer", request?.toolName);
      this.deps.activity?.(this.deps.threadId, undefined);
    });
  }

  /** An answer from here, even an error, would count: what gets no card is left to the terminal without a word. */
  private requested(id: string | number, m: ServerMessage, threadId: string): void {
    const { turnId } = m.params;
    const request: Request = { threadId, ...(typeof turnId === "string" ? { turnId } : {}), ...questionOf(m) };
    this.requests.set(id, request);
    const card = cardOf(m, this.patches.get(String(m.params.itemId)), this.cwd());
    if (!card) return;
    request.card = new AbortController();
    const { signal } = request.card;
    void this.askApps(card, threadId, signal).then((decision) => {
      if (signal.reason === LATER) return;
      if (this.requests.get(id) === request) {
        // The card ended and the question did not.
        if (!decision) return this.awaitAnswer();
        this.rpc?.answer(id, card.answer(decision));
      }
      if (card.toolName === "AskUserQuestion") {
        this.history?.add(questionLines(String(m.params.itemId), card.toolInput, answerText(decision), Date.now()));
      }
      if (decision?.behavior === "deny" && decision.message) void this.explain(request, decision.message);
    });
  }

  /** undefined: nobody answered here. */
  private async askApps(
    card: Pick<Card, "toolName" | "toolInput">,
    of: string,
    signal: AbortSignal,
  ): Promise<PermissionHookDecision | undefined> {
    const { history, deps } = this;
    if (!history || !deps.pendingPermissions || !deps.open()) return undefined;
    // Named as an agent's, also what the conversation itself asks: Codex says when a card is done, nothing is to be
    // concluded from what it does next.
    const payload = {
      session_id: history.sessionId,
      agent_id: of,
      tool_name: card.toolName,
      tool_input: card.toolInput,
    };
    const res = await deps.hooks
      .ingest(
        { hookEvent: "PermissionRequest", threadId: deps.threadId, payload },
        { receivedAt: deps.clock.now(), agent: "codex", signal, expiryMs: CARD_MS },
      )
      .catch((err) => deps.log?.("no card for what Codex asks", err));
    return res?.hookOutput?.hookSpecificOutput?.decision;
  }

  /** What the user said with a no. Codex goes on after it, so the words reach it in the same turn. */
  private async explain({ threadId, turnId }: Request, text: string): Promise<void> {
    const input = [{ type: "text", text: sanitizePaste(text), text_elements: [] }];
    try {
      await this.call("turn/steer", { threadId, expectedTurnId: turnId, input });
    } catch (err) {
      if (threadId === this.root && err instanceof RpcRefused) await this.prompt(text, "queue").catch(() => {});
      else this.deps.log?.("what was said with a no did not reach Codex", err);
    }
  }

  private dropRequests(): void {
    const requests = [...this.requests.values()];
    this.requests.clear();
    for (const { card } of requests) card?.abort(LATER);
  }

  // -- model, effort, usage ----------------------------------------------------------------------

  private configured({ collaborationMode: mode, serviceTier }: Settings): void {
    this.tier = serviceTier;
    if (mode) {
      this.mode = mode;
      if (mode.mode !== "plan") this.usual = mode.settings;
      this.showMode(mode.mode === "plan" ? "plan" : null);
    }
    void this.report();
  }

  private showMode(permissionMode: string | null): void {
    const { threadId, store, bus } = this.deps;
    const row = store.getThread(threadId);
    if (!row || !this.deps.open() || (row.permissionMode ?? null) === permissionMode) return;
    bus.publish("thread.updated", { thread: store.updateThread(threadId, { permissionMode }) }, threadId);
  }

  /** The daemon keeps the last ones of a thread. */
  private knownLimits(): AgentLimit[] {
    return this.limits ?? this.deps.store.getStatusline(this.deps.threadId)?.agentLimits ?? [];
  }

  private list(): Promise<CodexModel[]> {
    const all = async () => {
      const models: CodexModel[] = [];
      for (let cursor: string | null | undefined; ; ) {
        const params = cursor ? { cursor } : {};
        const page = await this.call<{ data?: CodexModel[]; nextCursor?: string | null }>("model/list", params);
        models.push(...(page.data ?? []));
        cursor = page.nextCursor;
        if (!cursor) return models;
      }
    };
    const asked = all();
    this.catalog = asked;
    asked.catch(() => {
      if (this.catalog === asked) this.catalog = undefined;
    });
    return asked;
  }

  /** What Claude Code's statusline says of its threads. */
  private async report(): Promise<void> {
    if (!this.mode) return;
    const models = await (this.catalog ?? this.list()).catch(() => []);
    if (!this.mode || this.closed) return;
    const { model, reasoning_effort: effort } = this.mode.settings;
    const now = { model, effort, tier: this.tier, ...this.context, limits: this.knownLimits() };
    this.tell("Statusline", statuslineOf(now, models));
  }

  async models(): Promise<ClaudeModel[]> {
    await this.reached();
    return (await this.list()).map(modelRow);
  }

  /** From the next turn on, for this conversation. */
  async choose(model: string | undefined, effort: string | undefined): Promise<void> {
    await this.reached();
    const now = this.mode?.settings;
    const wanted = model ?? now?.model;
    const row = (await this.list()).find((m) => m.model === wanted);
    if (!row) {
      // Also what an app offers that asked for Claude's models only.
      const why = model === undefined ? "its model is not in Codex's list" : `Codex offers no model "${model}"`;
      throw new CcxError("conflict", `This is a Codex thread, and ${why}. Choose the model in its terminal.`);
    }
    const levels = effortsOf(row);
    if (effort !== undefined && !levels.includes(effort)) {
      throw new CcxError("bad_request", `no effort level "${effort}" for "${row.displayName ?? row.model}"`);
    }
    // The level that is set may be one the new model does not have.
    const kept = now?.reasoning_effort;
    const level = effort ?? (kept && !levels.includes(kept) ? row.defaultReasoningEffort : undefined);
    const change = { ...(model !== undefined ? { model } : {}), ...(level ? { effort: level } : {}) };
    try {
      await this.call("thread/settings/update", { threadId: this.root, ...change });
    } catch (err) {
      throw new CcxError("conflict", `Codex did not take the model: ${(err as Error).message}`, { cause: err });
    }
  }

  private async reached(): Promise<void> {
    if (await this.until(() => this.following || this.asked !== undefined, this.t.ready)) if (this.following) return;
    throw new CcxError("conflict", "Codex cannot be asked about its models now; look at its terminal.");
  }

  // -- a finished plan ---------------------------------------------------------------------------

  /**
   * After a turn in plan mode the terminal asks whether to carry the plan out. The server does not know of it, and the
   * question stays when the next turn is begun from here: one more Enter there would begin the work a second time. So
   * it gets a card only when it is on the screen, and is taken away before anything is sent. `otherwise`: nothing asks.
   */
  private async planned(turnId: string, plan: string, otherwise: () => void): Promise<void> {
    const box = this.mode?.mode === "plan" ? this.deps.planBox : undefined;
    if (!box) return otherwise();
    const card = new AbortController();
    const mine = { turnId, card };
    this.plan = mine;
    const shown = await this.planBoxIs(true);
    if (this.plan !== mine || this.closed) return;
    if (!shown) {
      this.plan = undefined;
      return otherwise();
    }
    this.tell("Stop", {}); // the card is the news
    const watch = () =>
      this.after("plan", this.t.planLook, () => {
        void box
          .shown()
          .catch(() => true)
          .then((still) => {
            if (this.plan !== mine) return;
            if (still) return watch();
            this.dropPlan();
            if (!this.turn) this.setStatus("idle");
          });
      });
    watch();
    const of = this.root ?? "";
    const decision = await this.askApps({ toolName: "ExitPlanMode", toolInput: { plan } }, of, card.signal);
    if (this.plan !== mine || this.closed) return;
    if (!decision) return this.ask(PLAN_ASKED);
    try {
      if (decision.behavior === "allow") await this.implement();
      else if (decision.message) await this.prompt(decision.message);
      else {
        await this.leavePlan();
        if (!this.turn) this.setStatus("idle");
      }
    } catch (err) {
      this.deps.log?.("the answer to a plan did not reach Codex", err);
      this.ask(PLAN_ASKED);
    }
  }

  private async implement(): Promise<void> {
    await this.leavePlan();
    if (this.turn) return; // the terminal was faster
    const settings = this.mode?.settings;
    if (!settings) throw new Error("the model of the conversation is not known");
    const { model } = settings;
    let effort = settings.reasoning_effort;
    // As the terminal does: back to what was set before plan mode, or else to the user's own setting.
    if (this.usual?.model === model) effort = this.usual.reasoning_effort;
    else if (!this.usual) {
      const { config } = await this.call<{ config?: { model_reasoning_effort?: string | null } }>("config/read", {});
      effort = config?.model_reasoning_effort ?? null;
    }
    const mode = { mode: "default", settings: { model, reasoning_effort: effort, developer_instructions: null } };
    await this.prompt(IMPLEMENT, undefined, { collaborationMode: mode });
  }

  /** The question is gone from the terminal before anything else is sent. Never in a turn, which Esc would stop. */
  private async leavePlan(): Promise<void> {
    if (!this.plan) return;
    this.dropPlan();
    const box = this.deps.planBox;
    if (!box || this.turn || !(await box.shown().catch(() => false)) || this.turn) return;
    await box.dismiss();
    if (await this.planBoxIs(false)) return;
    this.ask(PLAN_ASKED);
    throw new CcxError("conflict", "Codex still asks about its plan; answer it in its terminal first.");
  }

  private dropPlan(): void {
    const { plan } = this;
    this.plan = undefined;
    this.stop("plan");
    plan?.card.abort();
  }

  private async planBoxIs(shown: boolean): Promise<boolean> {
    for (const until = Date.now() + this.t.planBox; ; await Bun.sleep(100)) {
      if ((await this.deps.planBox?.shown().catch(() => !shown)) === shown) return true;
      if (this.closed || this.turn || Date.now() > until) return false;
    }
  }

  // -- questions only the terminal can answer ----------------------------------------------------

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
        : "A question before it starts, usually whether you trust this folder",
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

  /** The conversation the terminal shows. */
  get conversation(): string | undefined {
    return this.root;
  }

  /** Its server has the conversation open. */
  async holds(id: string): Promise<boolean> {
    const { data } = await this.call<{ data?: string[] }>("thread/loaded/list", {}, 3000);
    return data?.includes(id) === true;
  }

  /** It is known what Codex does right now. */
  get following(): boolean {
    return this.rpc !== undefined && this.root !== undefined && !this.held;
  }

  /** Codex takes prompts. Refuses with what is in the way. */
  async ready(whileWorking?: PromptWhileWorking): Promise<void> {
    // The prompt it was started with goes first.
    await this.until(() => (this.following && !this.expecting) || this.asked !== undefined, this.t.ready);
    if (this.asked !== undefined) {
      throw new CcxError("conflict", "Codex is waiting for an answer in its terminal; answer it there first.");
    }
    if (this.waiting.size > 0) throw new CcxError("conflict", "Codex is waiting for an answer; give it first.");
    if (!this.following) throw new CcxError("conflict", "Codex is not ready for a prompt yet; try again in a moment.");
    if (this.turn && whileWorking === undefined) {
      throw new CcxError("conflict", `thread ${this.deps.threadId} is working; prompts are accepted when idle`);
    }
    await this.leavePlan();
  }

  /** `settings`: of the turn it begins and those after it. */
  async prompt(raw: string, whileWorking?: PromptWhileWorking, settings: object = {}): Promise<PromptDelivery> {
    const text = sanitizePaste(raw);
    if (text.trim() === "") throw new CcxError("bad_request", "prompt is empty");
    await this.ready(whileWorking);
    if (this.turn && whileWorking === "queue" && (this.writing.size > 0 || this.later.length > 0)) {
      this.later.push(text);
      return "queued";
    }
    if (this.turn && whileWorking === "interrupt") {
      const before = this.later.splice(0);
      if (!(await this.interrupt())) {
        this.later.unshift(...before);
        throw new CcxError("conflict", "Codex did not stop its turn; the prompt was not sent.");
      }
      return this.send([...before, text].join("\n\n"), settings);
    }
    return this.send(text, settings);
  }

  private async send(text: string, settings: object = {}): Promise<PromptDelivery> {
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
      await this.begun({ ...message, ...settings }, id);
      return "submitted";
    } catch (err) {
      if (err instanceof CcxError) throw err;
      if (err instanceof RpcLost) throw new CcxError("conflict", `Codex: ${UNCONFIRMED}`, { cause: err });
      throw new CcxError("conflict", `Codex did not take the prompt: ${(err as Error).message}`, { cause: err });
    }
  }

  /** What waited for the end of a reply. What Codex cannot take right now waits for its next step. */
  private async sendLater(): Promise<void> {
    if (this.sending || this.later.length === 0 || !this.deps.open()) return;
    this.sending = true;
    try {
      while (this.later.length > 0 && this.writing.size === 0) {
        await this.ready("queue");
        const text = this.later.shift();
        if (text === undefined) break;
        await this.send(text).catch((err) => {
          const content = `This may not have reached Codex: ${text}`;
          this.history?.add([
            { uuid: randomUUID(), at: Date.now(), type: "system", subtype: "informational", content },
          ]);
          this.deps.log?.("a queued prompt did not reach Codex", err);
        });
      }
    } catch (err) {
      this.deps.log?.("Codex takes no queued prompt now", err);
    } finally {
      this.sending = false;
    }
  }

  /** The daemon ends: what still waits is sent now, though the reply is lost for it. */
  async leave(): Promise<void> {
    if (!this.turn || this.later.length === 0 || !this.following) return;
    await this.send(this.later.splice(0).join("\n\n")).catch(() => {});
  }

  /** Its window goes: nothing more is said to it, and its turn is over if it can be told within `waitMs`. */
  async halt(waitMs: number): Promise<void> {
    this.later = [];
    await this.interrupt(waitMs);
  }

  /** As the next turn. */
  private async begun(params: object, id: string): Promise<void> {
    const { rpc } = this;
    try {
      await this.call("turn/start", params, this.t.answer);
    } catch (err) {
      if (!(err instanceof RpcLost)) throw err;
      // Codex is only slow and reads it yet: a second one would do its work twice.
      const slow = rpc !== undefined && this.rpc === rpc;
      if (!slow) await this.ready("queue");
      for (const until = Date.now() + (slow ? this.t.arrival : this.t.listed); ; await Bun.sleep(100)) {
        if (await this.arrived(id).catch(() => false)) return;
        if (Date.now() > until) break;
      }
      if (slow) throw new Error(UNCONFIRMED);
      await this.call("turn/start", params, this.t.answer);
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
        if (Date.now() > until) throw new Error(UNCONFIRMED);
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
    if (!turn) {
      if (this.plan) {
        await this.leavePlan();
        this.setStatus("idle");
      }
      return true;
    }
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

/** The plan a turn ended with. */
function planOf(turn: CodexTurn): string | undefined {
  const item = turn.items?.findLast((i) => i.type === "plan");
  return item && String(item.text ?? "");
}

/** As Claude Code notes the answers to a question. */
function answerText(decision: PermissionHookDecision | undefined): string {
  if (!decision) return "Answered in the terminal.";
  const answers = Object.entries((decision.updatedInput?.answers ?? {}) as Record<string, string>);
  return answers.length > 0 ? answers.map(([q, a]) => `"${q}"="${a}"`).join(", ") : "Not answered.";
}
