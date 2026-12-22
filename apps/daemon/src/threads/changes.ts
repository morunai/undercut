/**
 * GET /v1/threads/:id/changes: git/changes.ts for the thread's folder, only when a client asks. Clients that ask at the
 * same time share one read, and an answer is good for a few seconds unless the thread's status changed (a turn ended).
 */
import type { ThreadChangesResponse } from "@ccx/protocol";
import { CcxError } from "../errors";
import { readChanges } from "../git/changes";
import { createWorktreeManager } from "../git/worktrees";
import type { Clock, Store } from "../interfaces";

const KEEP_MS = 3000;

export interface ThreadChangesDeps {
  store: Pick<Store, "getThread">;
  clock: Clock;
  /** Tests count the reads. */
  readFolder?: (folder: string, now: number) => Promise<ThreadChangesResponse["changes"]>;
}

export class ThreadChangesReader {
  private readonly answers = new Map<string, { folder: string; at: number; answer: Promise<ThreadChangesResponse> }>();

  constructor(private readonly deps: ThreadChangesDeps) {}

  async read(threadId: string): Promise<ThreadChangesResponse> {
    const thread = this.deps.store.getThread(threadId);
    if (!thread) throw new CcxError("not_found", `thread ${threadId} not found`);
    const folder = thread.worktreePath || thread.cwd;
    if (!folder) return { threadId };
    const now = this.deps.clock.now();
    for (const [id, a] of this.answers) if (a.at + KEEP_MS <= now) this.answers.delete(id);
    const known = this.answers.get(threadId);
    if (known?.folder === folder) return known.answer;
    const answer = (this.deps.readFolder ?? readFolder)(folder, now).then((changes) => ({
      threadId,
      ...(changes ? { changes } : {}),
    }));
    // Kept from the moment it is there: one still running is shared however long it takes.
    const entry = { folder, at: Number.POSITIVE_INFINITY, answer };
    this.answers.set(threadId, entry);
    answer.then(
      () => {
        entry.at = this.deps.clock.now();
      },
      () => {
        if (this.answers.get(threadId) === entry) this.answers.delete(threadId);
      },
    );
    return answer;
  }

  /** The files may have changed: the next request reads them again. */
  forget(threadId: string): void {
    this.answers.delete(threadId);
  }
}

async function readFolder(folder: string, now: number): Promise<ThreadChangesResponse["changes"]> {
  const top = await createWorktreeManager().topLevel(folder);
  return top === undefined ? undefined : readChanges(top, now);
}
