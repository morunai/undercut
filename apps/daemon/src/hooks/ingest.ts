import type { HookIngestRequest, HookIngestResponse, SessionSource } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { Clock, HookIngest, ThreadService } from "../interfaces";
import { statusForHook } from "./status";

export interface HookIngestDeps {
  threads: Pick<ThreadService, "setStatus" | "sessionStarted">;
  clock: Clock;
}

const SOURCES: readonly SessionSource[] = ["startup", "resume", "clear", "compact", "fork"];

function str(payload: Record<string, unknown>, key: string): string | undefined {
  const v = payload[key];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * Payload-independent hook handling (SPEC §4.2): the status mapping (UserPromptSubmit → working,
 * Notification → needs_input, Stop → idle) and SessionStart → activeSessionId.
 * Unknown thread ids answer 404 (hook scripts ignore errors and exit 0).
 * TODO(M0): ADR 0001 D9 SessionStart source handling, D20 agent rows (PreToolUse/PostToolUse/
 * SubagentStop), permission long-poll (PermissionRequest), Statusline relay parsing, Stop exports.
 */
export function createHookIngest(deps: HookIngestDeps): HookIngest {
  return {
    async ingest(req: HookIngestRequest): Promise<HookIngestResponse> {
      const threadId = req.threadId;
      if (threadId === undefined) throw new CcxError("bad_request", "threadId is required");
      if (req.hookEvent === "SessionStart") {
        const id = str(req.payload, "session_id");
        if (!id) throw new CcxError("bad_request", "SessionStart payload needs session_id");
        const source = str(req.payload, "source");
        deps.threads.sessionStarted({
          id,
          threadId,
          // TODO(M0): ADR 0001 D2 — locate the transcript by glob; resume payloads point at the cwd's dir.
          transcriptPath: str(req.payload, "transcript_path") ?? "",
          cwd: str(req.payload, "cwd") ?? "",
          startedAt: deps.clock.now(),
          source: SOURCES.find((s) => s === source) ?? "unknown",
        });
        return { ok: true };
      }
      const status = statusForHook(req.hookEvent);
      if (status !== undefined) deps.threads.setStatus(threadId, status);
      return { ok: true };
    },
  };
}
