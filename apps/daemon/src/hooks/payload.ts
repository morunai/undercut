/**
 * Defensive readers for hook stdin (ADR 0002 D14: read only known fields, never trust shapes).
 * Every reader returns undefined for a missing or mistyped field instead of throwing.
 */
import { isAbsolute } from "node:path";
import { HOOK_EVENT_NAMES, type HookEventName } from "@ccx/protocol";

export type Payload = Record<string, unknown>;

export const HOOK_EVENT_SET: ReadonlySet<string> = new Set<string>(HOOK_EVENT_NAMES);

export function isHookEventName(name: string): name is HookEventName {
  return HOOK_EVENT_SET.has(name);
}

export function isPlainObject(value: unknown): value is Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Non-empty string of at most `max` characters. */
export function str(p: Payload, key: string, max = 4096): string | undefined {
  const v = p[key];
  return typeof v === "string" && v !== "" && v.length <= max ? v : undefined;
}

export function obj(p: Payload, key: string): Payload | undefined {
  const v = p[key];
  return isPlainObject(v) ? v : undefined;
}

export function num(p: Payload, key: string): number | undefined {
  const v = p[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Claude session ids are UUIDs; accept any short id-like token so fixtures and future shapes work. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** tool_use_id / agent_id / background task ids. */
export const TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** TMUX_PANE (`%7`). */
export const TMUX_PANE_RE = /^%[0-9]{1,9}$/;

export function sessionIdOf(p: Payload): string | undefined {
  const v = str(p, "session_id", 128);
  return v !== undefined && SESSION_ID_RE.test(v) ? v : undefined;
}

export function idOf(p: Payload, key: string): string | undefined {
  const v = str(p, key, 128);
  return v !== undefined && TOKEN_ID_RE.test(v) ? v : undefined;
}

/** Absolute path with no NUL; length-capped. */
export function pathOf(p: Payload, key: string): string | undefined {
  const v = str(p, key, 4096);
  return v !== undefined && isAbsolute(v) && !v.includes("\0") ? v : undefined;
}

/** `<task-notification>` or `<agent-message …>` turns are enqueued by Claude Code itself (D22). */
export function isSyntheticPrompt(prompt: string | undefined): boolean {
  if (prompt === undefined) return false;
  const t = prompt.trimStart();
  return t.startsWith("<task-notification>") || t.startsWith("<agent-message");
}
