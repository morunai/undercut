/**
 * Another agent goes on with a thread: the same row, tab and folder, so that two agents of one thread can never run at
 * once. The one that stops is only read, from local files and git, so it works when it is out of usage; no session,
 * transcript or conversation of either agent is ever deleted.
 *
 * The order is what keeps it safe (under the thread's lock):
 *   1. The text is made once. What cannot be read is known before anything stops.
 *   2. Thread.handoff says `starting`, still with the first agent: what a restart of the daemon goes by (recover.ts).
 *   3. The first agent is hung up on, and its window holds a placeholder. If it does not end, nothing else starts.
 *   4. The text is made again, with its last words, and the row changes hands in one transaction.
 *   5. The other agent starts with the text as its prompt. It is `done` once its conversation has it.
 * Whatever goes wrong before 5 is over brings the first agent back, with its conversation, and is told.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentInfo,
  HandoffPreview,
  HandoffRequest,
  HandoffWarning,
  Session,
  Statusline,
  Thread,
  ThreadHandoff,
  TranscriptMessage,
  TranscriptPage,
} from "@ccx/protocol";
import { TRANSCRIPT_PAGE_MAX } from "@ccx/protocol";
import { CcxError } from "../errors";
import type {
  AvailableAgents,
  Clock,
  EventBus,
  HandoffService,
  SessionHandoff,
  SessionPatch,
  Store,
  ThreadPatch,
  ThreadService,
} from "../interfaces";
import type { AuditLog } from "../permissions/audit";
import { DEFAULT_AGENT } from "../store/rows";
import { threadCwd } from "../threads/launch";
import type { ThreadHands } from "../threads/service";
import { buildHandoff, type Handoff } from "./build";
import { type Gathered, gather, isHandoff, PROGRAM } from "./gather";
import { gitFacts } from "./git";

export interface HandoffsDeps {
  store: Store;
  bus: EventBus;
  clock: Clock;
  threads: Pick<ThreadService, "setStatus" | "sessionStarted"> & {
    withHands<T>(threadId: string, work: (hands: ThreadHands) => Promise<T>): Promise<T>;
  };
  transcripts: Transcripts;
  agents: AvailableAgents;
  /** The reply the thread's agent is writing, as far as it is known. */
  writing?: (threadId: string) => string | undefined;
  /** The session's agent was ended, perhaps without a word: its cards and subagents end too. */
  sessionEnded?: (threadId: string, sessionId: string, at: number) => void;
  /** Whether the conversation runs somewhere outside the thread's window. */
  runsElsewhere?: (sessionId: string) => boolean;
  audit?: AuditLog;
  log?: (message: string, err?: unknown) => void;
  /** Between looks whether the agent that starts has the text (default 2000 ms; 0: only when it says so). */
  lookMs?: number;
}

export interface Transcripts {
  page(q: { threadId: string; sessionId?: string; limit?: number; cursor?: string }): Promise<TranscriptPage>;
}

const NOTE_BYTES = 4096;
/** How often, and how far apart, an empty conversation is read again. */
const UNWRITTEN_LOOKS = 5;
const UNWRITTEN_MS = 100;
const COMPANY: Record<string, string> = { claude: "Anthropic", codex: "OpenAI" };

/** The earlier session the agent that takes over goes on with, and what it knows. */
interface Back {
  sessionId: string;
  since: number;
  head?: string;
}

/** Everything a text is made from. */
interface Reading {
  /** The conversation, then what is queued for its agent. */
  messages: TranscriptMessage[];
  /** What the conversation has by itself: how far the user has read. */
  digest: string;
  queued: Said[];
  facts: Gathered;
  /** Its agent does something that a handoff ends, or waits for an answer in the middle of it. */
  busy: boolean;
  incomplete: boolean;
  back?: Back;
}

/** What only the daemon knows of a turn that runs: it is in no transcript yet. */
interface Unwritten {
  prompts: readonly Said[];
  reply?: string;
}

interface Said {
  text: string;
  at: number;
}

const agentOf = (t: Pick<Thread, "agent"> | Pick<Session, "agent">): string => t.agent ?? DEFAULT_AGENT;
const conflict = (message: string): CcxError => new CcxError("conflict", message);

export class Handoffs implements HandoffService {
  private readonly undoing = new Map<string, Promise<Thread>>();
  /** Threads whose window is between two agents right now. */
  private readonly inHand = new Set<string>();
  /** The commit a handoff began at, until the session that took it has it. */
  private readonly heads = new Map<string, string>();
  /** What was said to an agent since it last stopped. Claude Code tells of it at once, also of what it only queues. */
  private readonly said = new Map<string, Said[]>();
  /** What was queued for an agent when it was stopped for a handoff that the other one has not got yet. */
  private readonly kept = new Map<string, { agent: string; prompts: readonly Said[] }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;
  private looking = false;

  constructor(private readonly deps: HandoffsDeps) {
    this.unsubscribe = deps.bus.on("thread.status", (e) => {
      const { threadId, status } = e.payload;
      if (status !== "working" && status !== "needs_input") this.said.delete(threadId);
      if (status === "exited" || status === "failed") void this.settle(threadId, true);
    });
  }

  /** Follows the handoffs that were under way when the last daemon ended. */
  follow(): void {
    this.watch();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe();
  }

  /** The thread's window is between two agents: recovery leaves it alone. */
  busy(threadId: string): boolean {
    return this.inHand.has(threadId);
  }

  // -- the text ----------------------------------------------------------------------------------

  async preview(threadId: string, to: string): Promise<HandoffPreview> {
    const thread = this.thread(threadId);
    const from = agentOf(thread);
    if (from === to) throw conflict(`This thread is already with ${this.name(to)}.`);
    await this.allowed(thread, to);
    const reading = await this.read(thread, to);
    const { text, removedSecrets } = (await this.write(thread, to, reading, reading.busy)).handoff;
    return {
      threadId,
      from,
      to,
      recipient: COMPANY[to] ?? this.name(to),
      text,
      digest: reading.digest,
      removedSecrets,
      ...(reading.back ? { resumes: true } : {}),
      warnings: this.warnings(thread, to, reading),
    };
  }

  /** Refusals that need no look at the conversation. */
  private async allowed(thread: Thread, to: string): Promise<void> {
    const from = this.name(agentOf(thread));
    if (thread.unmanaged) throw conflict("This session runs outside Undercut. Move it into Undercut first.");
    if (thread.kind === "terminal") throw conflict("A terminal cannot be handed over, only a thread of its own.");
    if (underWay(thread)) {
      const other = this.name((thread.handoff as ThreadHandoff).from);
      throw conflict(`${from} is still taking over. Wait until it has begun, or go back to ${other}.`);
    }
    if (!thread.activeSessionId) throw conflict(`Nothing to hand over yet: ${from} has not started a conversation.`);
    if (thread.openElsewhere) throw conflict("This conversation is open in another terminal. Quit it there first.");
    await this.ready(to);
  }

  private async ready(id: string): Promise<AgentInfo> {
    const find = (list: AgentInfo[]) => list.find((a) => a.id === id);
    let agent = find(this.deps.agents.current());
    if (!agent) throw new CcxError("bad_request", `unknown agent "${id}"`);
    if (!agent.ready) agent = find(await this.deps.agents.refresh()) ?? agent;
    if (!agent.ready) throw conflict(agent.reason ?? `${agent.name} cannot start now.`);
    return agent;
  }

  private async read(thread: Thread, to: string, unwritten?: Unwritten): Promise<Reading> {
    const sessionId = thread.activeSessionId as string;
    const messages = await this.begun(thread.id, sessionId);
    const digest = digestOf(sessionId, messages);
    const queued = this.complete(messages, sessionId, unwritten ?? { prompts: this.queued(thread) });
    const back = await this.earlier(thread, to);
    if (back) messages.unshift(...(await this.others(thread, back.since)));
    const facts = gather(messages, back?.since);
    if (facts.ending === "nothing" && !back) {
      throw conflict(`Nothing to hand over yet: ${this.name(agentOf(thread))} has not started a conversation.`);
    }
    // Asked at the end of a turn (what to do about a usage limit): nothing runs.
    const asks = thread.status === "needs_input" && ["working", "asked", "plan"].includes(facts.ending);
    return {
      ...{ messages, digest, queued, facts },
      busy: thread.status === "working" || asks,
      // Its last words are only written while the daemon follows it (codex/link.ts).
      incomplete: thread.agent !== undefined && !unwritten && facts.ending === "working" && !RUNS.has(thread.status),
      ...(back ? { back } : {}),
    };
  }

  /** The conversation; one that has nothing yet gets a moment, as an agent tells of a turn before it writes it down. */
  private async begun(threadId: string, sessionId: string): Promise<TranscriptMessage[]> {
    for (let look = 0; ; look++) {
      const messages = await this.conversation(threadId, sessionId);
      if (messages.length > 0 || look === UNWRITTEN_LOOKS) return messages;
      await Bun.sleep(UNWRITTEN_MS);
    }
  }

  /** All of the main conversation, oldest first. */
  private async conversation(threadId: string, sessionId: string): Promise<TranscriptMessage[]> {
    for (let attempt = 0; ; attempt++) {
      try {
        const pages: TranscriptMessage[][] = [];
        for (let cursor: string | undefined; ; ) {
          const query = { threadId, sessionId, limit: TRANSCRIPT_PAGE_MAX, ...(cursor ? { cursor } : {}) };
          const page = await this.deps.transcripts.page(query);
          pages.unshift(page.messages);
          cursor = page.nextCursor;
          if (!cursor) return pages.flat();
        }
      } catch (err) {
        // The agent took back a part of the conversation between two pages.
        if (attempt === 2 || !(err instanceof CcxError && err.code === "bad_request")) throw err;
      }
    }
  }

  /** What else the thread's agent did here from then on: before `/new`, or `/clear`, in its terminal. Oldest first. */
  private async others(thread: Thread, since: number): Promise<TranscriptMessage[]> {
    const sessions = this.deps.store
      .listSessions({ threadId: thread.id })
      .filter(
        (s) => s.id !== thread.activeSessionId && agentOf(s) === agentOf(thread) && (s.endedAt ?? since) >= since,
      );
    const all = await Promise.all(sessions.map((s) => this.conversation(thread.id, s.id).catch(() => [])));
    const recent = all
      .map((messages) => messages.filter((m) => m.ts >= since))
      .filter((messages) => messages.length > 0);
    return recent.sort((a, b) => (a[0]?.ts ?? 0) - (b[0]?.ts ?? 0)).flat();
  }

  /** What was said to the thread's agent, as far as it may not have read it. */
  private queued(thread: Thread): Said[] {
    const kept = this.kept.get(thread.id);
    const before = kept?.agent === agentOf(thread) ? kept.prompts : [];
    return [...new Set([...before, ...(this.said.get(thread.id) ?? [])])];
  }

  /**
   * Adds the reply that was cut off and what was queued and never read, which a transcript has neither of. Returns the
   * latter.
   */
  private complete(messages: TranscriptMessage[], sessionId: string, { prompts, reply }: Unwritten): Said[] {
    const place = { sessionId, ts: this.deps.clock.now() };
    const has = (text: string) =>
      messages.some((m) => m.kind === "assistant_text" && m.text.trim().startsWith(text.trim()));
    const queued = unread(messages, prompts);
    if (reply?.trim() && !has(reply)) {
      messages.push({ kind: "assistant_text", uuid: randomUUID(), text: `${reply.trimEnd()} […]`, ...place });
    }
    for (const { text } of queued) messages.push({ kind: "user", uuid: randomUUID(), text, ...place });
    return queued;
  }

  /**
   * The session `to` had in this thread when it was handed over last, if it can be resumed: every session that took a
   * handoff remembers from whom, when, and at which commit.
   */
  private async earlier(thread: Thread, to: string): Promise<Back | undefined> {
    const from = agentOf(thread);
    const { store } = this.deps;
    const taken = store.listSessions({ threadId: thread.id }).flatMap((s): SessionHandoff[] => {
      const h = agentOf(s) === from ? store.getSessionHandoff(s.id) : undefined;
      const source = h && store.getSession(h.fromSessionId);
      return h && source?.threadId === thread.id && agentOf(source) === to ? [h] : [];
    });
    const last = taken.sort((a, b) => b.at - a.at)[0];
    if (!last) return undefined;
    const page = await this.deps.transcripts
      .page({ threadId: thread.id, sessionId: last.fromSessionId, limit: 1 })
      .catch(() => undefined);
    // Claude Code deletes old conversations: then it is a new session, with everything.
    if (!page?.messages.length) return undefined;
    // Codex tells some times in whole seconds.
    const since = Math.floor(last.at / 1000) * 1000;
    return { sessionId: last.fromSessionId, since, ...(last.head ? { head: last.head } : {}) };
  }

  private async write(
    thread: Thread,
    to: string,
    { messages, back, incomplete }: Reading,
    working: boolean,
    note?: string,
  ): Promise<{ handoff: Handoff; head?: string }> {
    const folder = threadCwd(thread);
    const git = await gitFacts(folder, back?.head);
    const handoff = buildHandoff({
      from: agentOf(thread),
      to,
      messages,
      folder,
      working,
      incomplete,
      ...(back ? { since: back.since } : {}),
      ...(git ? { git: git.facts } : {}),
      ...(thread.ports?.length ? { ports: thread.ports } : {}),
      ...(note ? { note } : {}),
    });
    return { handoff, ...(git?.head ? { head: git.head } : {}) };
  }

  private warnings(thread: Thread, to: string, { facts, busy, incomplete, queued }: Reading): HandoffWarning[] {
    const from = this.name(agentOf(thread));
    const other = this.name(to);
    const out: HandoffWarning[] = [];
    if (busy) {
      const text =
        thread.status === "needs_input"
          ? `${from} is waiting for your answer. It stops without one, and ${other} is told what it asked.`
          : `${from} is still working. It will be stopped, and ${other} also gets what ${from} writes until then.`;
      const n = queued.length;
      const yours = `${n === 1 ? "a message" : `${n} messages`} of yours that ${from} has not read yet`;
      out.push({ kind: "working", text: n > 0 ? text.replace(/\.$/, `, and ${yours}.`) : text });
    }
    const jobs = facts.background.length;
    if (jobs > 0) {
      const text = `${from} started ${jobs === 1 ? "a background job" : `${jobs} background jobs`} that may stop with it.`;
      out.push({ kind: "background", text });
    }
    const beside = this.deps.store
      .listThreads({ status: ["working", "needs_input"] })
      .find((t) => t.id !== thread.id && !t.unmanaged && (t.cwd || t.worktreePath) === threadCwd(thread));
    if (beside) out.push({ kind: "sameFolder", text: `"${beside.title}" is working in the same folder.` });
    const until = limitReached(this.deps.store.listStatuslines(), to, this.deps.clock.now());
    if (until !== undefined) {
      out.push({ kind: "limit", text: `${other} has reached its usage limit. It can go on ${timeText(until)}.` });
    }
    if (incomplete) {
      out.push({ kind: "incomplete", text: `The end of the conversation with ${from} may be missing from the text.` });
    }
    return out;
  }

  // -- over to the other agent -------------------------------------------------------------------

  async start(threadId: string, req: HandoffRequest): Promise<Thread> {
    const { to } = req;
    const note = req.note?.trim();
    if (note && Buffer.byteLength(note) > NOTE_BYTES) {
      throw new CcxError("bad_request", "This note is too long to send. Shorten it a little.");
    }
    return this.deps.threads.withHands(threadId, async (hands) => {
      const thread = this.thread(threadId);
      const from = agentOf(thread);
      // The second of two taps waited for the first.
      if (from === to) return thread;
      await this.allowed(thread, to);
      await hands.check();
      const reading = await this.read(thread, to);
      if (reading.back) this.free(reading.back.sessionId, to);
      const sessionId = thread.activeSessionId as string;
      if (!sameConversation(req.digest, reading.digest, sessionId, reading.messages, req.stopWork === true)) {
        throw conflict("The conversation has gone on since you looked. This is the text now.");
      }
      if (reading.busy && !req.stopWork) {
        throw conflict(`${this.name(from)} is working. Continue in ${this.name(to)} to stop it.`);
      }
      await this.write(thread, to, reading, reading.busy, note);

      if (reading.queued.length > 0) this.kept.set(threadId, { agent: from, prompts: reading.queued });
      else this.kept.delete(threadId);

      let bytes = 0;
      const mark: ThreadHandoff = { from, to, at: this.deps.clock.now(), state: "starting", sessionId };
      const next = await this.exchange(hands, thread, to, mark, async (at, unwritten) => {
        const last = await this.read(thread, to, unwritten);
        const { handoff, head } = await this.write(thread, to, last, reading.busy, note);
        bytes = Buffer.byteLength(handoff.text);
        if (head) this.heads.set(threadId, head);
        else this.heads.delete(threadId);
        return {
          prompt: handoff.text,
          handoff: { ...mark, at },
          given: { fromSessionId: sessionId, at, ...(head ? { head } : {}) },
          ...(last.back ? { sessionId: last.back.sessionId } : {}),
        };
      });
      this.deps.audit?.write({ kind: "thread.handoff", threadId, from, to, bytes, stoppedWork: reading.busy });
      this.watch();
      return next;
    });
  }

  undo(threadId: string): Promise<Thread> {
    const running = this.undoing.get(threadId);
    if (running) return running;
    const work = this.goBack(threadId).finally(() => this.undoing.delete(threadId));
    this.undoing.set(threadId, work);
    return work;
  }

  private goBack(threadId: string): Promise<Thread> {
    return this.deps.threads.withHands(threadId, async (hands) => {
      const thread = this.thread(threadId);
      const { handoff } = thread;
      if (!handoff) throw conflict("This thread was not handed over.");
      const { from: to, sessionId } = handoff;
      if (agentOf(thread) === to) return thread; // it did not get that far
      if (this.deps.store.getSession(sessionId)?.threadId !== threadId) {
        throw conflict(`The conversation with ${this.name(to)} is not in this thread any more.`);
      }
      await this.ready(to);
      await hands.check();
      this.free(sessionId, to);
      const mark: ThreadHandoff = { ...handoff, state: "starting" };
      const next = await this.exchange(hands, thread, to, mark, async (at) => {
        const head = (await gitFacts(threadCwd(thread)))?.head;
        const had = handoff.state === "done" ? thread.activeSessionId : undefined;
        // The one that had it goes on from here, should it get the thread again.
        const given = had ? { given: { fromSessionId: had, at, ...(head ? { head } : {}) } } : {};
        return { handoff: null, sessionId, ...given };
      });
      this.deps.audit?.write({ kind: "thread.handoff.undo", threadId, from: agentOf(thread), to });
      return next;
    });
  }

  private free(sessionId: string, agent: string): void {
    if (!this.deps.runsElsewhere?.(sessionId)) return;
    throw conflict(`The conversation with ${this.name(agent)} is open in another terminal. Quit it there first.`);
  }

  /** One agent out of the window and the other one in. Whatever fails brings the first one back. */
  private async exchange(
    hands: ThreadHands,
    thread: Thread,
    to: string,
    mark: ThreadHandoff,
    prepare: (at: number, unwritten: Unwritten) => Promise<Next>,
  ): Promise<Thread> {
    const { id } = thread;
    const from = this.name(agentOf(thread));
    const before: ThreadPatch = {
      agent: agentOf(thread),
      activeSessionId: thread.activeSessionId ?? null,
      handoff: thread.handoff ?? null,
    };
    // Its end clears both. Codex's last words are written when it stops. A command is noted in another form.
    const reply = thread.agent ? undefined : this.deps.writing?.(id);
    const unwritten: Unwritten = { prompts: this.queued(thread), ...(reply ? { reply } : {}) };
    this.inHand.add(id);
    try {
      this.update(id, { handoff: mark });
      let cleared = false;
      try {
        cleared = await hands.clear(`Handing over to ${this.name(to)}…`);
        // Two agents in one folder is the one thing that must not happen.
        if (!cleared) throw conflict(`${from} did not stop, so ${this.name(to)} was not started.`);
        const at = this.deps.clock.now();
        const next = await prepare(at, unwritten);
        const newSessionId = !next.sessionId && to === DEFAULT_AGENT ? randomUUID() : undefined;
        this.change(thread, to, at, next, newSessionId);
        await hands.start(next.prompt, newSessionId);
        return this.thread(id);
      } catch (err) {
        this.update(id, before);
        if (cleared) {
          const back = () => hands.start();
          await back().catch((e) => this.deps.log?.(`${from} not started again in ${id}`, e));
          if (thread.activeSessionId) this.session(thread.activeSessionId, { endedAt: null, endReason: null });
        }
        if (err instanceof CcxError && !cleared) throw err;
        this.deps.log?.(`${id} not handed over`, err);
        const why = err instanceof Error ? err.message : String(err);
        const lost = this.kept.has(id)
          ? " It has not read what you had queued: send that again, or hand over again."
          : "";
        const text = `${this.name(to)} could not start: ${why}. ${from} has the thread again.${lost}`;
        throw new CcxError("conflict", text, { cause: err });
      }
    } finally {
      this.inHand.delete(id);
    }
  }

  /** The thread changes hands. All of the row that is not about its agent stays as it is. */
  private change(thread: Thread, to: string, at: number, next: Next, newSessionId: string | undefined): void {
    const { store, bus } = this.deps;
    const { id, activeSessionId: old } = thread;
    if (old) this.deps.sessionEnded?.(id, old, at);
    store.transaction(() => {
      if (old && store.getSession(old)) store.updateSession(old, { endedAt: at, endReason: "handoff" });
      if (newSessionId) {
        // Known from the start: Claude Code's word that it began can get lost with a restart of the daemon.
        const place = { threadId: id, cwd: threadCwd(thread), transcriptPath: "" };
        store.upsertSession({ id: newSessionId, startedAt: at, source: "startup", ...place });
      }
      const target = next.sessionId ?? newSessionId;
      if (target && next.given) store.updateSession(target, { handoff: next.given });
      store.updateThread(id, {
        agent: to,
        activeSessionId: next.sessionId ?? null,
        handoff: next.handoff,
        // Of the agent that is gone.
        ...{ pendingInput: null, awaitingTrust: false, permissionMode: null, exitCode: null, lastExit: null },
      });
    });
    for (const sessionId of [old, next.sessionId ?? newSessionId]) {
      const session = sessionId ? store.getSession(sessionId) : undefined;
      if (session) bus.publish("session.updated", { session }, id);
    }
    bus.publish("thread.updated", { thread: this.thread(id) }, id);
    this.deps.threads.setStatus(id, "idle");
  }

  // -- whether it arrived ------------------------------------------------------------------------

  /** Something was said to the thread's agent, or is queued for it. */
  prompted(threadId: string, prompt: string): void {
    const thread = this.deps.store.getThread(threadId);
    if (!thread) return;
    if (isHandoff(prompt)) {
      if (underWay(thread)) this.done(thread);
      return;
    }
    this.kept.delete(threadId);
    // It never got the text, and the user went on with it all the same: it has the thread now, like after any handoff.
    if (missed(thread)) this.done(thread);
    // A command of the program itself is nothing to hand over.
    if (PROGRAM.test(prompt.trim())) return;
    const one = { text: prompt, at: this.deps.clock.now() };
    this.said.set(threadId, [...(this.said.get(threadId) ?? []), one].slice(-20));
  }

  private watch(): void {
    const every = this.deps.lookMs ?? 2000;
    if (this.timer || every <= 0) return;
    this.timer = setInterval(() => void this.look(), every);
    this.timer.unref?.();
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const open = this.deps.store.listThreads().filter(underWay);
      if (open.length === 0) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      for (const t of open) await this.settle(t.id, t.status === "exited" || t.status === "failed");
    } finally {
      this.looking = false;
    }
  }

  /** `ended`: the agent that was to take over is gone. */
  private async settle(threadId: string, ended: boolean): Promise<void> {
    const current = () => {
      const t = this.deps.store.getThread(threadId);
      return t && underWay(t) && !this.inHand.has(threadId) ? t : undefined;
    };
    const thread = current();
    if (!thread) return;
    const arrived = await handoffArrived(this.deps, thread).catch((err) => {
      this.deps.log?.(`handoff of ${threadId} not looked for`, err);
      return false;
    });
    const now = current();
    if (!now || now.handoff?.at !== thread.handoff?.at) return;
    if (arrived) this.done(now);
    else if (ended) this.failed(now);
  }

  private done(thread: Thread): void {
    const { store } = this.deps;
    const { id } = thread;
    const handoff = thread.handoff as ThreadHandoff;
    const sessionId = sessionOf(store, thread);
    const session = sessionId ? store.getSession(sessionId) : undefined;
    if (session && thread.activeSessionId !== session.id) {
      const { endedAt: _at, endReason: _why, ...live } = session;
      this.deps.threads.sessionStarted(live);
    }
    const { error: _error, ...over } = handoff;
    this.update(id, { handoff: { ...over, state: "done" } });
    this.kept.delete(id);
    if (!session || store.getSessionHandoff(session.id)?.at === handoff.at) return;
    const given = (head: string | undefined) =>
      this.session(session.id, {
        handoff: { fromSessionId: handoff.sessionId, at: handoff.at, ...(head ? { head } : {}) },
      });
    const known = this.heads.get(id);
    this.heads.delete(id);
    given(known);
    if (known) return;
    // The daemon was started again in between: it can hardly have committed yet.
    void gitFacts(threadCwd(thread))
      .then((git) => git?.head && given(git.head))
      .catch((err) => this.deps.log?.(`commit of ${id} not read`, err));
  }

  private failed(thread: Thread): void {
    const { store } = this.deps;
    const handoff = thread.handoff as ThreadHandoff;
    const name = this.name(handoff.to);
    const error = `${name} ended before it took over. Its terminal may say why.`;
    this.update(thread.id, { handoff: { ...handoff, state: "failed", error } });
    // Perhaps because it could not go on with its earlier session: it is not asked to a second time.
    for (const s of store.listSessions({ threadId: thread.id })) {
      const given = store.getSessionHandoff(s.id);
      if (given && given.fromSessionId === thread.activeSessionId) this.session(s.id, { handoff: null });
    }
  }

  // -- helpers -----------------------------------------------------------------------------------

  private thread(id: string): Thread {
    const thread = this.deps.store.getThread(id);
    if (!thread) throw new CcxError("not_found", `thread ${id} not found`);
    return thread;
  }

  private name(agent: string): string {
    return this.deps.agents.current().find((a) => a.id === agent)?.name ?? agent;
  }

  private update(id: string, patch: ThreadPatch): void {
    this.deps.bus.publish("thread.updated", { thread: this.deps.store.updateThread(id, patch) }, id);
  }

  private session(id: string, patch: SessionPatch): void {
    if (!this.deps.store.getSession(id)) return;
    const session = this.deps.store.updateSession(id, patch);
    this.deps.bus.publish("session.updated", { session }, session.threadId);
  }
}

/** What the window gets after the first agent has left it. */
interface Next {
  prompt?: string;
  /** The session to resume; absent: a new one. */
  sessionId?: string;
  /** What the session that goes on remembers of it. */
  given?: SessionHandoff;
  handoff: ThreadHandoff | null;
}

const RUNS: ReadonlySet<Thread["status"]> = new Set(["working", "needs_input", "idle", "done"]);

/** The thread is with the agent that takes over, which has not got the text yet. */
export const underWay = (t: Thread): boolean => t.handoff?.state === "starting" && t.handoff.to === agentOf(t);

/** The thread is with the agent that was to take over, which ended before it had the text. */
export const missed = (t: Thread): boolean => t.handoff?.state === "failed" && t.handoff.to === agentOf(t);

/** The session of the agent that takes over, also one that it has not said a word about. */
function sessionOf(store: Pick<Store, "listSessions" | "getSessionHandoff">, thread: Thread): string | undefined {
  if (thread.activeSessionId) return thread.activeSessionId;
  const at = thread.handoff?.at;
  return store.listSessions({ threadId: thread.id }).find((s) => store.getSessionHandoff(s.id)?.at === at)?.id;
}

/** Whether the conversation of the agent that takes over has the text. */
export async function handoffArrived(
  deps: { store: Pick<Store, "listSessions" | "getSessionHandoff">; transcripts: Transcripts },
  thread: Thread,
): Promise<boolean> {
  const sessionId = sessionOf(deps.store, thread);
  if (!sessionId) return false;
  const { messages } = await deps.transcripts.page({ threadId: thread.id, sessionId, limit: TRANSCRIPT_PAGE_MAX });
  const since = Math.floor((thread.handoff?.at ?? 0) / 1000) * 1000;
  return messages.some((m) => m.kind === "user" && m.ts >= since && isHandoff(m.text));
}

// --- what is queued ---------------------------------------------------------------------------------

/** Between what tells of a prompt and the time its message has; Codex tells some in whole seconds. */
const SAID_SLACK_MS = 2000;

/**
 * The prompts that are not in the conversation. One is when it has a message with the same words from that time on, or
 * as the user's newest; each message is that of one prompt.
 */
function unread(messages: readonly TranscriptMessage[], prompts: readonly Said[]): Said[] {
  const read = messages.flatMap((m) => {
    if (m.kind === "user") return [{ text: m.text.trim(), ts: m.ts, cut: m.truncated === true }];
    // A command or skill of the user's own.
    return m.kind === "local_command" && m.command ? [{ text: m.command.trim(), ts: m.ts, cut: false }] : [];
  });
  const newest = read.at(-1);
  return prompts.filter(({ text: raw, at }) => {
    const text = raw.trim();
    const i = read.findLastIndex((m) => {
      const same = m.text === text || (m.cut && text.startsWith(m.text.slice(0, 1000)));
      const since = m.ts >= at - SAID_SLACK_MS;
      return same ? since || m === newest : since && m.text.startsWith(text);
    });
    if (i >= 0) read.splice(i, 1);
    return i < 0;
  });
}

// --- the digest ------------------------------------------------------------------------------------

/** What a text is made of. Others come without a turn: a name for the conversation, how long a turn took. */
const SAYS: ReadonlySet<TranscriptMessage["kind"]> = new Set([
  ...(["user", "assistant_text", "tool_use", "tool_result", "agent_message", "compact_boundary"] as const),
]);
const short = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 16);
const says = (m: TranscriptMessage): boolean => SAYS.has(m.kind) || (m.kind === "system" && m.subtype === "api_error");

/** Which conversation, the user's last message in it, and its last message: how far the user has read. */
function digestOf(sessionId: string, messages: readonly TranscriptMessage[]): string {
  const asked = messages.findLast((m) => m.kind === "user")?.uuid ?? "";
  return [sessionId, asked, messages.findLast(says)?.uuid ?? ""].map(short).join(".");
}

/**
 * Whether the user may send what the conversation is now. An agent that works writes faster than anybody confirms: when
 * its turn is to be stopped (`goesOn`), what came after the text the user saw is fine, as long as nothing the user saw
 * was taken back. The last message is no sign of that, since calls that run side by side leave some of theirs off the
 * conversation; the user's own last one is.
 */
function sameConversation(
  digest: string,
  now: string,
  sessionId: string,
  messages: readonly TranscriptMessage[],
  goesOn: boolean,
): boolean {
  if (digest === now) return true;
  const [session, asked] = digest.split(".");
  if (!goesOn || session !== short(sessionId)) return false;
  return asked === short("") || messages.some((m) => m.kind === "user" && short(m.uuid) === asked);
}

// --- limits ----------------------------------------------------------------------------------------

/** When the agent's account can go on, if it is known to be at a limit now (epoch ms). */
function limitReached(lines: readonly Statusline[], agent: string, now: number): number | undefined {
  const of = (s: Statusline) =>
    agent === DEFAULT_AGENT
      ? [
          { usedPct: s.limit5hPct ?? 0, resetsAt: s.limit5hResetsAt },
          { usedPct: s.limit7dPct ?? 0, resetsAt: s.limit7dResetsAt },
        ].filter((l) => l.resetsAt !== undefined)
      : (s.agentLimits ?? []);
  const newest = [...lines].sort((a, b) => b.updatedAt - a.updatedAt).find((s) => of(s).length > 0);
  const reached = (newest ? of(newest) : []).flatMap(({ usedPct, resetsAt }) =>
    usedPct >= 100 && resetsAt !== undefined && resetsAt > now ? [resetsAt] : [],
  );
  return reached.length > 0 ? Math.max(...reached) : undefined;
}

function timeText(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return `at ${time}`;
  return `on ${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} at ${time}`;
}
