/**
 * Gated prompt injection into a running claude TUI (ADR 0001 D25, D26, Q10; ADR 0002 C22, S5).
 *
 * 1. Hook-state gate: the thread must be `idle` (or user-`done`) with no pending PermissionRequest.
 *    `needs_input` / `working` / a pending permission → CcxError("conflict").
 * 2. Screen gate: capture-pane must show an empty input prompt (`ready`). A dialog, the trust dialog,
 *    a busy footer or anything unrecognised → CcxError("conflict"). With `makeRoom`
 *    a panel of Claude Code's own (/cost, /model) is closed with Esc, and text somebody left in the box goes to Claude
 *    Code's stash with ctrl+s: Claude Code puts it back after the prompt. Without it both refuse.
 * 3. Bracketed paste through a named buffer (`load-buffer -b ccx-<uuid>` + `paste-buffer -p -d`), never
 *    `send-keys -l` and never key names for user text.
 * 4. Re-check the screen, then `Enter`. If a dialog appeared in between, the text stays in the type-ahead box
 *    and the result is `pending` (an Enter would approve the tool, VERIFIED).
 *    With `whileWorking` a busy claude takes the paste too: Claude Code queues it. `interrupt` then presses Esc once
 *    the prompt is seen in the queue (Claude Code stops the turn and reads the queue), never before: the turn may
 *    have ended by itself, and Esc would stop the new one.
 *    `interrupt` alone is the Stop button: one Esc. Stopped before Claude wrote anything, Claude Code puts the prompt
 *    back in its box, where it would block the next one: it is cleared (ctrl+y in the terminal brings it back).
 * 5. Confirmation by the next UserPromptSubmit is the hooks module's job (delivery `submitted` = Enter sent).
 */
import type { PromptRequest, PromptResponse, SetModelResponse, ThreadStatus } from "@ccx/protocol";
import { CcxError } from "../errors";
import type { ScreenInspector, ScreenState, TmuxServerControl } from "../interfaces";
import {
  agentList,
  boxText,
  boxTitle,
  classifyScreen,
  createScreenInspector,
  type ModelPicker,
  modelPicker,
  modelSwitchQuestion,
  openTitle,
  showsQueue,
  showsStash,
} from "./screen";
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

export interface ModelChoice {
  /** Row of the picker, from 1, and the name it must have. Absent: the model in use. */
  model?: { row: number; label: string };
  /** All levels, lowest first, and one of them. */
  effort?: { level: string; levels: readonly string[] };
  /** Yes, switch although the conversation is cached for the other model. */
  confirm?: boolean;
}

/** Thread statuses in which claude sits at its input prompt. */
const PASTE_STATUSES: ReadonlySet<ThreadStatus> = new Set(["idle", "done"]);
/** Screen states after our own paste in which Enter submits our text (and nothing else). */
const SUBMIT_STATES: ReadonlySet<ScreenState> = new Set(["input_pending", "ready", "busy"]);
/** A prompt sent this recently may not show as a running turn yet. */
const JUST_SENT_MS = 1_000;
const CLEAR_TRIES = 3;
/** Looks at a thread that is idle while its screen still shows the turn: about a second. */
const ENDING_TRIES = 10;
const PICKER_TRIES = 30;
/** Keys to get from any row of the list of agents to `main`; a long draft takes some Downs to leave. */
const LIST_STEPS = 80;
/** One level of the way to an agent in Claude Code's list. */
export interface AgentStep {
  row: number;
  label: string;
}

/** Rows further down to look at: an agent that has just ended stays in the list for a moment. */
const AGENT_TRIES = 4;
/** The input box is back (also with a draft in it). */
const AT_PROMPT: ReadonlySet<ScreenState> = new Set(["ready", "busy", "input_pending"]);
/** Claude Code's `chat:stash`; with an empty box it brings the draft back. */
const STASH_KEY: readonly string[] = ["C-s"];
/** Ctrl+U clears to the start of a line, then joins it to the one above: enough for any text shown unfolded. */
const CLEAR_KEYS: readonly string[] = Array.from({ length: 20 }, () => "C-u");

export class PromptInjector {
  private readonly screen: ScreenInspector;
  private readonly settleMs: number;
  /** Pane → when a prompt was last submitted to it. */
  private readonly sent = new Map<string, number>();

  constructor(private readonly deps: PromptInjectorDeps) {
    this.screen = deps.screen ?? createScreenInspector(deps.tmux);
    this.settleMs = deps.settleMs ?? 300;
  }

  /** D25 steps 1–4. The caller holds the thread lock and has started claude (dormant/exited are refused). */
  async inject(target: PromptTarget, req: PromptRequest, opts: { makeRoom?: boolean } = {}): Promise<PromptResponse> {
    const text = promptText(req.text, { asCommand: req.asCommand === true });
    const queueing = req.whileWorking !== undefined;
    if (!PASTE_STATUSES.has(target.status) && !(queueing && target.status === "working")) {
      throw new CcxError("conflict", `thread ${target.threadId} is ${target.status}; prompts are accepted when idle`);
    }
    if (target.permissionPending) {
      throw new CcxError("conflict", `thread ${target.threadId} is waiting for a permission decision`);
    }
    let before = await this.atMain(target);
    // The turn is over, and Claude Code still runs its Stop hooks: the screen follows in a moment.
    for (let i = 0; before === "busy" && !queueing && i < ENDING_TRIES; i++) {
      if (this.settleMs > 0) await Bun.sleep(this.settleMs / 3);
      before = await this.screen.inspect(target.paneId);
    }
    const makeRoom = opts.makeRoom === true && req.submit !== false;
    if (makeRoom && before === "panel") before = await this.closePanel(target);
    const drafted = makeRoom && before === "input_pending";
    if (drafted) before = await this.stashDraft(target, queueing);
    if (before !== "ready" && !(queueing && before === "busy")) throw await this.refusal(target, before);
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
    this.sent.set(target.paneId, Date.now());
    if (before !== "busy" && target.status !== "working") return { ok: true, delivery: "submitted" };
    if (req.whileWorking !== "interrupt") return { ok: true, delivery: "queued" };

    if (this.settleMs > 0) await Bun.sleep(this.settleMs);
    const queued = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
    const now = classifyScreen(queued);
    // The draft is back in the box, where it hides the footer.
    if (now !== "busy" && !(drafted && now === "input_pending")) return { ok: true, delivery: "submitted" };
    // Not in the queue: Claude has read it already, or this Claude Code does not show its queue.
    if (!showsQueue(queued)) return { ok: true, delivery: "queued" };
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return { ok: true, delivery: "queued" };
    await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
    if (!drafted) await this.clearReturned(target);
    return { ok: true, delivery: "submitted" };
  }

  /**
   * What the screen shows, with the input box on the conversation itself. The terminal may show one of its agents: a
   * prompt would go to that agent, and Esc would stop it. Only arrow keys, and Enter on the row `main`; a draft in the
   * box comes along.
   */
  private async atMain(target: PromptTarget): Promise<ScreenState> {
    const see = () => this.deps.tmux.capturePane(target.paneId, { ansi: true });
    let shown = await see();
    for (let i = 0; i < LIST_STEPS; i++) {
      const list = agentList(shown);
      if (!list || (list.shown === "main" && !list.at)) return classifyScreen(shown);
      if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return classifyScreen(shown);
      // On the row `main` of a list that shows it already, Up goes back to the box.
      const key = !list.at ? "Down" : list.at === "main" && list.shown === "agent" ? "Enter" : "Up";
      await this.deps.tmux.sendKeysToPane(target.paneId, [key]);
      const now = () => JSON.stringify(agentList(shown));
      const before = now();
      // From one agent up to the next nothing changes that `agentList` tells.
      const looks = key === "Up" && list.at === "agent" ? 3 : 20;
      for (let j = 0; j < looks && now() === before; j++) {
        if (this.settleMs > 0) await Bun.sleep(this.settleMs / 10);
        shown = await see();
      }
      // A second Enter could reach the box and send the draft in it.
      if (key === "Enter" && now() === before) break;
    }
    throw new CcxError(
      "conflict",
      `the terminal of thread ${target.threadId} shows one of its agents; go back to main there first`,
    );
  }

  /** The terminal shows the conversation itself. */
  async viewMain(target: PromptTarget): Promise<void> {
    await this.atMain(target);
  }

  /**
   * The terminal shows an agent of Claude Code's list. `path`: from an agent of the conversation down to it, as an
   * agent's own agents are only listed while that one is on screen; `row` counts from the first below `main` or below
   * that agent. Taken is that row or one just below it, whichever has `label` over its input box; when none has, it
   * goes back to `main` and refuses. Only arrow keys, and Enter in the list.
   */
  async viewAgent(target: PromptTarget, path: readonly AgentStep[]): Promise<void> {
    // Straight from the agent on screen: its own agents, listed only now, can be in the way. From `main` they are not.
    const shown = agentList(await this.deps.tmux.capturePane(target.paneId, { ansi: true }))?.shown;
    if (shown === "agent" && (await this.walkTo(target, path, 1))) return;
    await this.atMain(target);
    if (await this.walkTo(target, path, AGENT_TRIES)) return;
    await this.atMain(target);
    const label = path.at(-1)?.label;
    throw new CcxError("conflict", `Claude Code's list in thread ${target.threadId} does not show "${label}"`);
  }

  /** `tries`: rows to look at per step. The arrow keys of a step go out together, so that it looks like one move. */
  private async walkTo(target: PromptTarget, path: readonly AgentStep[], tries: number): Promise<boolean> {
    let shown = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
    const press = async (keys: readonly string[], there: () => boolean, looks: number) => {
      if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return false;
      await this.deps.tmux.sendKeysToPane(target.paneId, keys);
      for (let i = 0; i < looks; i++) {
        shown = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
        if (there()) return true;
        if (this.settleMs > 0) await Bun.sleep(this.settleMs / 10);
      }
      return false;
    };
    const list = () => agentList(shown);
    // Into the list, on `main`: a draft of several lines takes some Downs. Keys left in the list go up there.
    for (let i = 0; list() && list()?.at !== "main" && i < LIST_STEPS; i++) {
      await press([list()?.at ? "Up" : "Down"], () => list()?.at === "main", 3);
    }
    if (list()?.at !== "main") return false;
    for (const { row, label } of path) {
      let found = false;
      const isIt = () => list()?.shown === "agent" && sameTitle(boxTitle(shown), label);
      for (let i = 0; i < tries && !found; i++) {
        const downs = i === 0 ? row + 1 : 1;
        if (!(await press(Array(downs).fill("Down"), () => list()?.at === "agent", 5))) continue;
        const before = boxTitle(shown);
        const another = () => list()?.shown === "agent" && boxTitle(shown) !== before;
        await press(["Enter"], () => isIt() || another(), 20);
        found = isIt();
      }
      if (!found) return false;
    }
    // Back to the input box: in the list, letters are commands (`x` stops an agent). Not one Up more: in the box it
    // would bring back an earlier prompt.
    // Together only where the way back is known: with an agent's own agents on it the list has changed since.
    const [only, ...more] = path;
    if (only && more.length === 0) await press(Array(only.row + 1).fill("Up"), () => list()?.at !== "agent", 5);
    for (let i = 0; list()?.at && i < LIST_STEPS; i++) await press(["Up"], () => !list()?.at, 3);
    return true;
  }

  /**
   * Esc until the panel is gone (one with tabs takes two); returns what the screen shows then. Each Esc only for a
   * panel on a screen that has answered the one before: on the input box Esc would stop the turn or clear the text.
   */
  private async closePanel(target: PromptTarget): Promise<ScreenState> {
    for (let i = 0; i < CLEAR_TRIES; i++) {
      const shown = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
      if (classifyScreen(shown) !== "panel") return classifyScreen(shown);
      if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return "panel";
      await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
      let now = shown;
      for (let j = 0; j < CLEAR_TRIES && (now === shown || classifyScreen(now) === "unknown"); j++) {
        if (this.settleMs > 0) await Bun.sleep(this.settleMs);
        now = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
      }
      if (now === shown || classifyScreen(now) !== "panel") return classifyScreen(now);
    }
    return "panel";
  }

  /**
   * Model and effort of the running session, through the /model picker: `s` there means this session only, while
   * `/model <name>` and `/effort <level>` also change the user's default. Every key goes to a picker just seen on
   * screen; when it does not follow, it is closed with nothing changed.
   */
  async chooseModel(target: PromptTarget, want: ModelChoice): Promise<SetModelResponse> {
    const { threadId, paneId } = target;
    const command: PromptRequest = { text: "/model", asCommand: true, whileWorking: "queue" };
    const sent = await this.inject(target, command, { makeRoom: true });
    let shown = "";
    /** The first screen that `is`; undefined after about 2 s. */
    const see = async <T>(is: (capture: string) => T | undefined): Promise<T | undefined> => {
      for (let i = 0; i < PICKER_TRIES; i++) {
        shown = await this.deps.tmux.capturePane(paneId, { ansi: true });
        const found = is(shown);
        if (found !== undefined) return found;
        if (this.settleMs > 0) await Bun.sleep(this.settleMs / 4);
      }
      return undefined;
    };
    const press = async (key: string) => {
      if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return;
      await this.deps.tmux.sendKeysToPane(paneId, [key]);
    };
    const giveUp = async (why: string): Promise<never> => {
      if (classifyScreen(shown) === "panel") await this.closePanel(target);
      throw new CcxError("conflict", `thread ${threadId}: ${why}; the model was not changed`);
    };

    const opened = sent.delivery === "pending" ? undefined : await see(modelPicker);
    if (!opened) return giveUp("Claude Code did not open its model picker");
    let at: ModelPicker = opened;
    /** One key at a time, each time a step nearer. */
    const walk = async (place: (p: ModelPicker) => number, to: number, back: string, on: string): Promise<boolean> => {
      for (let from = place(at); from !== to; from = place(at)) {
        if (from < 0) return false;
        await press(from < to ? on : back);
        const next = await see((c) => {
          const now = modelPicker(c);
          return now && place(now) !== from ? now : undefined;
        });
        if (!next || Math.abs(place(next) - to) >= Math.abs(from - to)) return false;
        at = next;
      }
      return true;
    };
    const { row, label } = want.model ?? at;
    if (!want.model && !at.current) return giveUp("Claude Code's picker does not show the model in use");
    // A narrow pane cuts the label: `Default` for `Default (recommended)`.
    if (!(await walk((p) => p.row, row, "Up", "Down")) || at.label.split(" ")[0] !== label.split(" ")[0]) {
      return giveUp(`Claude Code's picker does not have "${label}" in that place`);
    }
    if (want.effort) {
      const { level, levels } = want.effort;
      const place = (p: ModelPicker) => levels.indexOf(p.effort ?? "");
      if (!(await walk(place, levels.indexOf(level), "Left", "Right")) || at.row !== row) {
        return giveUp(`Claude Code's picker does not offer the effort "${level}" for "${at.label}"`);
      }
    }

    await press("s");
    const atPrompt = (c: string) => (AT_PROMPT.has(classifyScreen(c)) ? true : undefined);
    const after = await see((c) => modelSwitchQuestion(c) ?? atPrompt(c));
    if (after === undefined) {
      if (modelPicker(shown)) return giveUp("Claude Code's picker stayed open");
      throw await this.refusal(target, classifyScreen(shown));
    }
    if (after === true) return { applied: true };
    await press(want.confirm ? "Enter" : "Escape");
    // "No" goes back to the picker. A screen caught half drawn is neither.
    await see((c) => (modelSwitchQuestion(c) === undefined && classifyScreen(c) === "panel" ? true : atPrompt(c)));
    const state = classifyScreen(shown) === "panel" ? await this.closePanel(target) : classifyScreen(shown);
    if (!AT_PROMPT.has(state)) throw await this.refusal(target, state);
    return want.confirm ? { applied: true } : { applied: false, confirm: after };
  }

  private async refusal(target: PromptTarget, state: ScreenState): Promise<CcxError> {
    const covered = state === "dialog" || state === "panel" || state === "unknown";
    const capture = covered ? await this.deps.tmux.capturePane(target.paneId).catch(() => "") : "";
    return new CcxError("conflict", screenRefusal(target.threadId, state, openTitle(capture)));
  }

  /**
   * Somebody's unsent text out of the box, into Claude Code's stash; returns what the screen shows then. Nothing is
   * lost or sent when that does not work.
   */
  private async stashDraft(target: PromptTarget, queueing: boolean): Promise<ScreenState> {
    const refuse = (why: string, capture: string) => {
      const text = boxText(capture);
      const quoted = text.length > 60 ? `${text.slice(0, 59)}…` : text;
      return new CcxError(
        "conflict",
        `thread ${target.threadId} has unsent text in its terminal ("${quoted}") ${why}: send or clear it there first`,
      );
    };
    let capture = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
    // It holds one draft; a second one would replace it.
    if (showsStash(capture)) throw refuse("and another draft stashed", capture);
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return "input_pending";
    await this.deps.tmux.sendKeysToPane(target.paneId, STASH_KEY);
    for (let i = 0; i < CLEAR_TRIES; i++) {
      if (this.settleMs > 0) await Bun.sleep(this.settleMs);
      capture = await this.deps.tmux.capturePane(target.paneId, { ansi: true });
      const state = classifyScreen(capture);
      if (state === "input_pending") continue;
      // Working after all, and the caller did not ask to queue: back in the box.
      if (state === "busy" && !queueing) await this.deps.tmux.sendKeysToPane(target.paneId, STASH_KEY);
      return state;
    }
    throw refuse("that could not be set aside", capture);
  }

  /**
   * Stop the current turn: one Esc. False when nothing runs. A panel over the box is closed first, also when nothing
   * runs. Refused while a dialog is open: Esc would answer it.
   * Text the user has in the input box stays there. `pressed` is called right after the Esc.
   */
  async interrupt(target: PromptTarget, pressed?: () => void): Promise<boolean> {
    if (target.permissionPending) {
      throw new CcxError("conflict", `thread ${target.threadId} is waiting for a permission decision`);
    }
    let screen = await this.atMain(target);
    const sentAt = this.sent.get(target.paneId) ?? 0;
    const atPrompt = () => screen === "ready" || screen === "input_pending";
    while (target.status !== "working" && atPrompt() && Date.now() - sentAt < JUST_SENT_MS) {
      await Bun.sleep(50);
      screen = await this.screen.inspect(target.paneId);
    }
    if (screen === "panel") {
      screen = await this.closePanel(target);
      if (screen === "panel") throw await this.refusal(target, screen);
      if (target.status === "working" && screen === "ready") {
        pressed?.(); // the turn has ended meanwhile
        return true;
      }
    }
    if (screen === "dialog" || screen === "trust") throw await this.refusal(target, screen);
    if (target.status !== "working" && screen !== "busy") return false;
    if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) {
      throw new CcxError(
        "conflict",
        `claude is not the foreground job in thread ${target.threadId}; nothing was typed`,
      );
    }
    await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
    pressed?.();
    if (screen === "unknown") {
      // A menu covered the box: the Esc closed that, the turn goes on.
      if (this.settleMs > 0) await Bun.sleep(this.settleMs);
      if ((await this.screen.inspect(target.paneId)) !== "busy") return true;
      await this.deps.tmux.sendKeysToPane(target.paneId, ["Escape"]);
      pressed?.();
    }
    if (screen !== "input_pending") await this.clearReturned(target);
    return true;
  }

  /** The box was empty before the Esc: text in it now is the prompt Claude Code gave back. */
  private async clearReturned(target: PromptTarget): Promise<void> {
    for (let i = 0; i < CLEAR_TRIES; i++) {
      if (this.settleMs > 0) await Bun.sleep(this.settleMs);
      if ((await this.screen.inspect(target.paneId)) !== "input_pending") return;
      if (target.claudeOwnsPane && !(await target.claudeOwnsPane())) return;
      await this.deps.tmux.sendKeysToPane(target.paneId, CLEAR_KEYS);
    }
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

function screenRefusal(threadId: string, state: ScreenState, title: string): string {
  const open = title && ` ("${title}")`;
  switch (state) {
    case "dialog":
      return `thread ${threadId} shows a dialog${open}; answer it first`;
    case "panel":
      return `thread ${threadId} shows a panel${open}; close it in the terminal first`;
    case "trust":
      return `thread ${threadId} waits for the folder-trust answer`;
    case "busy":
      return `thread ${threadId} is working; prompts are accepted when idle`;
    case "input_pending":
      return `thread ${threadId} already has text in its input box`;
    default:
      return `thread ${threadId} is not at an empty input prompt${open}`;
  }
}

/** Claude Code shortens a long name with `…`, and breaks no line in it. */
function sameTitle(title: string | undefined, label: string): boolean {
  if (!title) return false;
  const name = label.replace(/\s+/g, " ").trim();
  return title.endsWith("…") ? name.startsWith(title.slice(0, -1).trimEnd()) : title === name;
}
