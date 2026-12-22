/**
 * Gated prompt injection into a running claude TUI (ADR 0001 D25, D26, Q10; ADR 0002 C22, S5).
 *
 * 1. Hook-state gate: the thread must be `idle` (or user-`done`) with no pending PermissionRequest.
 *    `needs_input` / `working` / a pending permission → CcxError("conflict").
 * 2. Screen gate: capture-pane must show an empty input prompt (`ready`). A dialog, the trust dialog,
 *    type-ahead text, a busy footer or anything unrecognised → CcxError("conflict").
 * 3. Bracketed paste through a named buffer (`load-buffer -b ccx-<uuid>` + `paste-buffer -p -d`), never
 *    `send-keys -l` and never key names for user text.
 * 4. Re-check the screen, then `Enter`. If a dialog appeared in between, the text stays in the type-ahead box
 *    and the result is `pending` (an Enter would approve the tool, VERIFIED).
 *    With `whileWorking` a busy claude takes the paste too: Claude Code queues it. `interrupt` then presses Esc once
 *    the prompt is seen in the queue (Claude Code stops the turn and reads the queue), never before: the turn may
 *    have ended by itself, and Esc would stop the new one.
 * 5. Confirmation by the next UserPromptSubmit is the hooks module's job (delivery `submitted` = Enter sent).
 */
import type { PromptRequest, PromptResponse, ThreadStatus } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { ScreenInspector, ScreenState, TmuxServerControl } from "../interfaces";
import { classifyScreen, createScreenInspector, showsQueue } from "./screen";
import { promptText } from "./text";

export interface PromptInjectorDeps {
  tmux: Pick<TmuxServerControl, "capturePane" | "pasteBracketed" | "sendKeysToPane">;
  /** Default: createScreenInspector(tmux). */
  screen?: ScreenInspector;
  /** Pause between the paste and the re-check + Enter (the TUI can swallow an Enter read with the paste). Default 300. */
  settleMs?: number;
}

export interface PromptTarget {
  threadId: string;
  /** Thread.tmuxPaneId (D27). */
  paneId: string;
  status: ThreadStatus;
  /** true when a PermissionRequest of this thread is `pending` (D25.1). */
  permissionPending?: boolean;
  /**
   * Terminal threads: true while the thread's own claude (not the user's shell, not another program) is the pane's
   * foreground job. Checked before the paste, between load-buffer and paste-buffer, and again before Enter; false
   * refuses (the text would otherwise run as a shell command).
   */
  claudeOwnsPane?: () => Promise<boolean>;
}

/** Thread statuses in which claude sits at its input prompt. */
const PASTE_STATUSES: ReadonlySet<ThreadStatus> = new Set(["idle", "done"]);
/** Screen states after our own paste in which Enter submits our text (and nothing else). */
const SUBMIT_STATES: ReadonlySet<ScreenState> = new Set(["input_pending", "ready", "busy"]);

export class PromptInjector {
  private readonly screen: ScreenInspector;
  private readonly settleMs: number;

  constructor(private readonly deps: PromptInjectorDeps) {
    this.screen = deps.screen ?? createScreenInspector(deps.tmux);
    this.settleMs = deps.settleMs ?? 300;
  }

  /** D25 steps 1–4. The caller holds the thread lock and has started claude (dormant/exited are refused). */
  async inject(target: PromptTarget, req: PromptRequest): Promise<PromptResponse> {
    const text = promptText(req.text, { asCommand: req.asCommand === true });
    const queueing = req.whileWorking !== undefined;
    if (!PASTE_STATUSES.has(target.status) && !(queueing && target.status === "working")) {
      throw new CcxError("conflict", `thread ${target.threadId} is ${target.status}; prompts are accepted when idle`);
    }
    if (target.permissionPending) {
      throw new CcxError("conflict", `thread ${target.threadId} is waiting for a permission decision`);
    }
    const before = await this.screen.inspect(target.paneId);
    if (before !== "ready" && !(queueing && before === "busy"))
      throw new CcxError("conflict", screenRefusal(target.threadId, before));
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) {
      throw new CcxError(
        "conflict",
        `claude is not the foreground job in thread ${target.threadId}; nothing was typed`,
      );
    }

    // …and again immediately before the text reaches the pane (between load-buffer and paste-buffer).
    const guard = target.claudeOwnsPane;
    await this.deps.tmux.pasteBracketed(target.paneId, text, guard ? { guard } : {});
    if (req.submit === false) return { ok: true, delivery: "pending" };

    if (this.settleMs > 0) await Bun.sleep(this.settleMs);
    const after = await this.screen.inspect(target.paneId);
    if (!SUBMIT_STATES.has(after)) return { ok: true, delivery: "pending" };
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) {
      throw new CcxError(
        "conflict",
        `claude left the foreground in thread ${target.threadId}; the text was pasted but not submitted`,
      );
    }
    await this.deps.tmux.sendKeysToPane(target.paneId, ["Enter"]);
    if (before !== "busy" && target.status !== "working") return { ok: true, delivery: "submitted" };
    if (req.whileWorking !== "interrupt") return { ok: true, delivery: "queued" };

    if (this.settleMs > 0) await Bun.sleep(this.settleMs);
    const queued = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
    if (classifyScreen(queued) !== "busy") return { ok: true, delivery: "submitted" };
    // Not in the queue: Claude has read it already, or this Claude Code does not show its queue.
    if (!showsQueue(queued)) return { ok: true, delivery: "queued" };
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return { ok: true, delivery: "queued" };
    await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
    return { ok: true, delivery: "submitted" };
  }

  /**
   * Stop the current turn: one Esc. False when nothing runs. Refused while a dialog is open: Esc would answer it.
   * Text in the input box stays there.
   */
  async interrupt(target: PromptTarget): Promise<boolean> {
    if (target.permissionPending) {
      throw new CcxError("conflict", `thread ${target.threadId} is waiting for a permission decision`);
    }
    const screen = await this.screen.inspect(target.paneId);
    if (screen === "dialog" || screen === "trust") {
      throw new CcxError("conflict", screenRefusal(target.threadId, screen));
    }
    if (target.status !== "working" && screen !== "busy") return false;
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) {
      throw new CcxError(
        "conflict",
        `claude is not the foreground job in thread ${target.threadId}; nothing was typed`,
      );
    }
    await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
    return true;
  }

  /**
   * Q12 / S7: the human pressed "trust" in the app. Only when the trust dialog is on screen; moves the selection
   * to "Yes, I trust this folder" (the default is "No, exit") and confirms. Never called automatically.
   */
  async answerTrust(threadId: string, paneId: string): Promise<void> {
    const capture = async () => this.deps.tmux.capturePane(paneId);
    let screen = await capture();
    if (!/trust this folder|Quick safety check/i.test(screen)) {
      throw new CcxError("conflict", `thread ${threadId} shows no folder-trust dialog`);
    }
    if (!selectedLine(screen).includes("Yes")) {
      await this.deps.tmux.sendKeysToPane(paneId, ["Down"]);
      if (this.settleMs > 0) await Bun.sleep(Math.min(this.settleMs, 200));
      screen = await capture();
    }
    const selected = selectedLine(screen);
    if (!/Yes, I trust/i.test(selected)) {
      throw new CcxError("conflict", `thread ${threadId}: could not select "Yes, I trust this folder"`);
    }
    await this.deps.tmux.sendKeysToPane(paneId, ["Enter"]);
  }
}

/** Text of the selection-cursor line of a dialog (`❯ No, exit`). */
function selectedLine(screen: string): string {
  return (
    screen
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("❯"))
      .at(-1) ?? ""
  );
}

function screenRefusal(threadId: string, state: ScreenState): string {
  switch (state) {
    case "dialog":
      return `thread ${threadId} shows a dialog; answer it first`;
    case "trust":
      return `thread ${threadId} waits for the folder-trust answer`;
    case "busy":
      return `thread ${threadId} is working; prompts are accepted when idle`;
    case "input_pending":
      return `thread ${threadId} already has text in its input box`;
    default:
      return `thread ${threadId} is not at an empty input prompt`;
  }
}
