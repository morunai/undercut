/**
 * What an allowed request gives back besides "allow" (ADR 0002 D15). Claude Code goes on asking about a question and a
 * plan unless the input of the call comes back with it: for a question with `answers` by question, the form its hooks
 * documentation gives; for a plan as it was sent. No other tool's input is ever returned.
 */
import type { PermissionDecisionRequest, PermissionRequest } from "@ccx/protocol";
import { CcxError } from "../errors";
import { sanitizeText } from "./digest";

const ANSWER_MAX = 4000;
/** `ccx-permission-hook` prints nothing of an answer over 64 KiB, and Claude would go on waiting: room for the rest of it. */
const INPUT_MAX_BYTES = 60 * 1024;

/** undefined = nothing to give back. Throws when a question is allowed without its answers, or anything else with some. */
export function returnedInput(
  { toolName, toolInput }: PermissionRequest,
  { decision, answers }: PermissionDecisionRequest,
): Record<string, unknown> | undefined {
  const isAnswer = toolName === "AskUserQuestion" && decision === "allow";
  if (answers && !isAnswer) throw new CcxError("bad_request", "only a question that is allowed takes answers");
  if (decision !== "allow") return undefined;
  if (isAnswer) return bounded({ ...toolInput, answers: checked(toolInput.questions, answers ?? {}) });
  return toolName === "ExitPlanMode" ? bounded(toolInput) : undefined;
}

function checked(questions: unknown, answers: Record<string, string>): Record<string, string> {
  const asked = (Array.isArray(questions) ? questions : []).map((q) => (q as { question?: unknown } | null)?.question);
  const texts = asked.filter((text): text is string => typeof text === "string" && text !== "");
  if (!Array.isArray(questions) || texts.length === 0 || texts.length !== asked.length) {
    throw new CcxError("bad_request", "this question can only be answered in the terminal");
  }
  const given: [string, string][] = texts.map((text) => [
    text,
    Object.hasOwn(answers, text) ? sanitizeText(answers[text] ?? "", ANSWER_MAX).trim() : "",
  ]);
  if (given.some(([, answer]) => !answer)) {
    throw new CcxError("bad_request", "every question needs an answer; or answer in the terminal");
  }
  if (Object.keys(answers).some((text) => !texts.includes(text))) {
    throw new CcxError("bad_request", "an answer belongs to none of the questions");
  }
  return Object.fromEntries(given);
}

function bounded(input: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(input)) > INPUT_MAX_BYTES) {
    throw new CcxError("bad_request", "too long to answer here; answer in the terminal");
  }
  return input;
}
