/**
 * The tool calls a transcript shows without their results. A result means that the call's permission dialog was answered:
 * hooks tell that for Bash and agents only (HOOK_REGISTRATIONS), and the request on the clients would stand until the turn ends.
 */
import type { PermissionRequest, TranscriptMessage } from "@ccx/protocol";

type Call = { name: string; input: unknown };

/** Calls kept per thread; the oldest go first (one that was interrupted never gets a result). */
const MAX_OPEN = 32;
/** Long texts are cut in transcript messages: this much of them has to be the same. */
const TEXT_COMPARED = 1000;

export class OpenCalls {
  private readonly open = new Map<string, Map<string, Call>>();

  /** The calls of `messages` that now have a result. */
  note(threadId: string, messages: readonly TranscriptMessage[]): Call[] {
    const done: Call[] = [];
    const calls = this.open.get(threadId) ?? new Map<string, Call>();
    for (const m of messages) {
      if (m.kind === "tool_use") {
        calls.set(m.toolUseId, { name: m.name, input: m.input });
        const oldest = calls.size > MAX_OPEN ? calls.keys().next().value : undefined;
        if (oldest !== undefined) calls.delete(oldest);
      } else if (m.kind === "tool_result") {
        const call = calls.get(m.toolUseId);
        if (call) done.push(call);
        calls.delete(m.toolUseId);
      }
    }
    if (calls.size > 0) this.open.set(threadId, calls);
    else this.open.delete(threadId);
    return done;
  }

  forget(threadId: string): void {
    this.open.delete(threadId);
  }
}

/** The hook's input is the transcript's with defaults filled in (`replace_all: false`, a plan read from its file). */
export function asksFor(permission: PermissionRequest, call: Call): boolean {
  return permission.toolName === call.name && holds(permission.toolInput, call.input);
}

function holds(whole: unknown, part: unknown): boolean {
  if (typeof whole === "string" && typeof part === "string" && part.length > TEXT_COMPARED) {
    return whole.startsWith(part.slice(0, TEXT_COMPARED));
  }
  if (Array.isArray(whole) && Array.isArray(part)) {
    return whole.length === part.length && part.every((p, i) => holds(whole[i], p));
  }
  if (isObject(whole) && isObject(part)) return Object.keys(part).every((key) => holds(whole[key], part[key]));
  return whole === part;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
