import type { Clock, EventBus, Recovery, RecoveryReport, Store, TmuxAdapter } from "../interfaces";
import { DORMANT_PROCESS } from "../threads/launch";
import type { DaemonThreadService } from "../threads/service";

export interface RecoveryDeps {
  store: Store;
  tmux: TmuxAdapter;
  threads: Pick<DaemonThreadService, "recreateDormant" | "markDormant" | "openThread" | "setStatus">;
  bus: EventBus;
  clock: Clock;
  log?: (message: string, err?: unknown) => void;
}

/**
 * Start-up reconciliation of SQLite with live tmux (SPEC §4.6):
 * - every thread without a window gets a dormant placeholder window (claude is NOT started); its
 *   claude resumes when the thread is opened (ThreadService.openThread / a prompt). Pinned threads
 *   are opened immediately. Never starts N claude processes at once for unpinned threads.
 * - threads whose window was recreated cannot still be working: working/needs_input → idle.
 * - running agents of those threads become `interrupted` (they died with the old claude).
 * - windows without a thread are reported, never killed.
 * TODO(M0): ADR 0001 §3.9 lazy-window mechanism (open-on-select hooks) and D11 cross-check with
 * `claude agents --json`.
 */
export function createRecovery(deps: RecoveryDeps): Recovery {
  return {
    async reconcile(): Promise<RecoveryReport> {
      const report: RecoveryReport = { windowsRecreated: [], resumed: [], agentsInterrupted: 0, orphanWindows: [] };
      const threads = deps.store.listThreads();
      const ids = new Set(threads.map((t) => t.id));
      const recreated = new Set<string>();

      await deps.tmux.ensureSession();
      const windows = await deps.tmux.listWindows();
      const live = new Map(windows.map((w) => [w.name, w]));
      for (const w of windows) if (!ids.has(w.name)) report.orphanWindows.push(w.name);

      for (const thread of threads) {
        const win = live.get(thread.tmuxWindow);
        if (win) {
          if (win.currentCommand === DORMANT_PROCESS) deps.threads.markDormant(thread.id);
          continue;
        }
        try {
          await deps.threads.recreateDormant(thread);
          report.windowsRecreated.push(thread.id);
          recreated.add(thread.id);
        } catch (err) {
          deps.log?.(`recovery: could not recreate window for ${thread.id}`, err);
        }
      }

      for (const thread of threads) {
        if (!recreated.has(thread.id)) continue;
        if (thread.status === "working" || thread.status === "needs_input") deps.threads.setStatus(thread.id, "idle");
        if (!thread.pinned) continue;
        try {
          await deps.threads.openThread(thread.id);
          report.resumed.push(thread.id);
        } catch (err) {
          deps.log?.(`recovery: could not resume pinned thread ${thread.id}`, err);
        }
      }

      // Only agents whose claude died with its window; a daemon-only restart leaves them running.
      const endedAt = deps.clock.now();
      for (const agent of deps.store.listAgents({ status: ["running"] })) {
        if (!recreated.has(agent.threadId)) continue;
        const ended = deps.store.updateAgent(agent.id, { status: "interrupted", endedAt });
        deps.bus.publish("agent.ended", { agent: ended }, ended.threadId);
        report.agentsInterrupted++;
      }
      return report;
    },
  };
}
