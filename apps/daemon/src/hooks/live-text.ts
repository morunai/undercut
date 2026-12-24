/**
 * A reply while Claude writes it: the MessageDisplay hook hands over each batch of finished lines, and clients get them
 * as `transcript.partial` until the transcript has the whole message. The first lines go out at once, the rest at most
 * every GAP_MS. Each batch comes from a process of its own, so a later one can overtake: it waits for its turn. After one
 * that got lost (the hook gave up) nothing more is sent: a text with a hole would read wrong, and the finished one is on
 * its way. A client that connects gets what was sent so far once, as one `whole` part (`whole()`).
 */
import type { EventPayload } from "@ccx/protocol";
import type { EventBus } from "../interfaces";
import type { Payload } from "./payload";

export const GAP_MS = 80;
const MAX_ID = 128;
const MAX_EARLY = 32;
/** Longest text kept for `whole()`; a longer one shows with the finished message. */
export const MAX_WHOLE = 200_000;

interface Message {
  id: string;
  sessionId: string;
  /** Index of the batch expected next. */
  next: number;
  /** Events published so far. */
  parts: number;
  /** Their text; undefined past MAX_WHOLE. */
  sent: string | undefined;
  held: string;
  final: boolean;
  /** Batches that came before their turn. */
  early: Map<number, { delta: string; final: boolean }>;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

export class LiveText {
  /** The message each thread is writing. */
  private readonly messages = new Map<string, Message>();

  constructor(
    private readonly bus: Pick<EventBus, "publish">,
    private readonly gapMs = GAP_MS,
  ) {}

  take(threadId: string, sessionId: string, p: Payload): void {
    const { message_id: id, index, delta, final } = p;
    // Subagents have transcripts of their own.
    if (typeof p.agent_id === "string" && p.agent_id !== "") return;
    if (typeof id !== "string" || id === "" || id.length > MAX_ID || typeof delta !== "string") return;
    if (typeof index !== "number") return;
    let m = this.messages.get(threadId);
    if (m?.id !== id) {
      if (index !== 0) return;
      this.drop(threadId);
      m = { id, sessionId, next: 0, parts: 0, sent: "", held: "", final: false, early: new Map() };
      this.messages.set(threadId, m);
    }
    if (index !== m.next) {
      if (index > m.next && m.early.size < MAX_EARLY) m.early.set(index, { delta, final: final === true });
      return;
    }
    let batch: { delta: string; final: boolean } | undefined = { delta, final: final === true };
    while (batch) {
      m.early.delete(m.next++);
      m.held += batch.delta;
      m.final = batch.final;
      batch = m.early.get(m.next);
    }
    if (m.final || !m.timer) this.send(threadId, m);
  }

  /** Each reply being written, as far as it was sent: for a client that missed its parts. */
  whole(): EventPayload<"transcript.partial">[] {
    const out: EventPayload<"transcript.partial">[] = [];
    for (const [threadId, m] of this.messages) {
      if (m.parts === 0 || m.sent === undefined) continue;
      const { sessionId, id: messageId, sent: text } = m;
      out.push({ threadId, sessionId, messageId, part: m.parts - 1, text, final: false, whole: true });
    }
    return out;
  }

  /** The turn ended or the thread is gone. */
  drop(threadId: string): void {
    clearTimeout(this.messages.get(threadId)?.timer);
    this.messages.delete(threadId);
  }

  close(): void {
    for (const threadId of [...this.messages.keys()]) this.drop(threadId);
  }

  private send(threadId: string, m: Message): void {
    clearTimeout(m.timer);
    m.timer = undefined;
    if (m.held === "" && !m.final) return;
    const { sessionId, id: messageId, held: text, final } = m;
    m.held = "";
    m.sent = m.sent !== undefined && m.sent.length + text.length <= MAX_WHOLE ? m.sent + text : undefined;
    this.bus.publish("transcript.partial", { threadId, sessionId, messageId, part: m.parts++, text, final }, threadId);
    if (final) {
      this.drop(threadId);
      return;
    }
    m.timer = setTimeout(() => this.send(threadId, m), this.gapMs);
    m.timer.unref?.();
  }
}
