/**
 * A reply while Claude writes it: the MessageDisplay hook hands over each batch of finished lines, and clients get them
 * as `transcript.partial` until the transcript has the whole message. The first lines go out at once, the rest at most
 * every GAP_MS. A batch that got lost (the hook gave up) ends the message here: half a text would read wrong, and the
 * finished one is on its way.
 */
import type { EventBus } from "../interfaces";
import type { Payload } from "./payload";

export const GAP_MS = 80;
const MAX_ID = 128;

interface Message {
  id: string;
  sessionId: string;
  /** Index of the batch expected next. */
  next: number;
  /** Events published so far. */
  parts: number;
  held: string;
  final: boolean;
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
    let m = this.messages.get(threadId);
    if (m?.id !== id) {
      this.drop(threadId);
      if (index !== 0) return;
      m = { id, sessionId, next: 0, parts: 0, held: "", final: false };
      this.messages.set(threadId, m);
    }
    if (index !== m.next) {
      this.drop(threadId);
      return;
    }
    m.next++;
    m.held += delta;
    m.final = final === true;
    if (m.final || !m.timer) this.send(threadId, m);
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
    this.bus.publish("transcript.partial", { threadId, sessionId, messageId, part: m.parts++, text, final }, threadId);
    if (final) {
      this.drop(threadId);
      return;
    }
    m.timer = setTimeout(() => this.send(threadId, m), this.gapMs);
    m.timer.unref?.();
  }
}
