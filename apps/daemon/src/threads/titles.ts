/**
 * Readable thread titles (QA P2): a project full of "Terminal", "New thread" and "Terminal session …" rows is hard
 * to scan. Until the user renames a thread (Thread.titleSource `user`), ccx titles it itself:
 *
 * - Claude threads: from the first prompt (one short line), set once.
 * - Terminal tabs: from what runs in them, kept current: the foreground job (`npm run dev`, `vim notes.md`) or, at
 *   the prompt, the shell and folder (`zsh — shop`). While claude runs there, the first prompt's title stays.
 * - Placeholders and automatic titles are unique within a project ("Terminal", "Terminal 2", …).
 */
import { basename } from "node:path";
import type { Thread, TitleSource } from "@ccx/protocol";
import { isHandoff } from "../handoff/gather";
import type { Store } from "../interfaces";
import { singleLine } from "../text";
import { foregroundInspector, isClaudeCommand, isShellName, type PaneInspector, type PaneSnapshot } from "./foreground";

/** Titles clients use as placeholders: replaced by a readable one. Compared case-insensitively, numbered forms too. */
const PLACEHOLDERS = ["new thread", "terminal", "new terminal", "new claude thread", "claude", "terminal session"];

export function isPlaceholderTitle(title: string | undefined): boolean {
  if (title === undefined) return true;
  const t = singleLine(title)
    .trim()
    .toLowerCase()
    .replace(/\s+\d+$/, "");
  return t === "" || PLACEHOLDERS.includes(t) || /^terminal session\b/.test(t);
}

const TITLE_MAX = 48;

/** One short line from a prompt: first meaningful line, markdown markers dropped, cut at a word. Slash commands: none. */
export function promptTitle(prompt: string): string | undefined {
  if (isHandoff(prompt)) return undefined; // nobody wrote that
  const line = prompt
    .split(/\r?\n/)
    .map((l) =>
      singleLine(l)
        .replace(/^\s*(?:[#>*-]+|\d+[.)])\s*/, "")
        .replace(/[`*_]+/g, "")
        .trim(),
    )
    .find((l) => l.length > 0);
  if (!line || line.startsWith("/")) return undefined;
  if (line.length <= TITLE_MAX) return line.replace(/[\s.:;,!?]+$/, "") || undefined;
  const cut = line.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s.:;,!?]+$/, "")}…`;
}

/** `~` for the home folder, else the folder's name. */
function folderName(path: string | undefined, home: string | undefined): string | undefined {
  if (!path) return undefined;
  if (home && path === home) return "~";
  return basename(path) || path;
}

/** The command a person would recognise: program name (no path) and its arguments, short. */
function shortJob(args: string): string {
  const words = args.trim().split(/\s+/);
  const [first = "", second = ""] = words;
  // An interpreter running a script by path (`node /usr/local/bin/npm run dev`): show the script's name.
  const start =
    /^(node|bun|deno|python[\d.]*|ruby|perl|sh|bash|zsh)$/.test(basename(first)) && second.includes("/") ? 1 : 0;
  const shown = [basename(words[start] ?? ""), ...words.slice(start + 1)].join(" ");
  return shown.length > TITLE_MAX ? `${shown.slice(0, TITLE_MAX - 1).trimEnd()}…` : shown;
}

/**
 * Title of a terminal tab from what runs in it. `claude` true when claude is the foreground job (the caller keeps a
 * prompt title then). undefined when it cannot tell.
 */
export function jobTitle(
  snap: PaneSnapshot,
  cwd: string | undefined,
  home?: string,
): { title: string; claude: boolean } | undefined {
  const l = snap.leader;
  const dir = folderName(cwd, home);
  const shell = basename(l.comm.replace(/^-/, ""));
  if (l.tpgid <= 0) return undefined;
  if (l.tpgid === l.pgid) {
    if (!isShellName(l.comm)) return undefined;
    return { title: dir ? `${shell} — ${dir}` : shell, claude: false };
  }
  const fg = snap.processes.filter((p) => p.pgid === l.tpgid);
  const head = fg.find((p) => p.pid === l.tpgid) ?? fg[0];
  if (!head) return undefined;
  if (fg.some((p) => isClaudeCommand(p.comm, p.args)))
    return { title: dir ? `claude — ${dir}` : "claude", claude: true };
  const job = shortJob(head.args || head.comm);
  return job ? { title: job, claude: false } : undefined;
}

/** `title`, or `title 2`, `title 3`… so it differs from every title in `taken`. */
export function uniqueTitle(title: string, taken: Pick<ReadonlySet<string>, "has">): string {
  if (!taken.has(title)) return title;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${title} ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return title;
}

/** Titles of the other threads of a project. */
export function projectTitles(store: Pick<Store, "threadTitles">, projectId: string, except?: string): Set<string> {
  return new Set(
    store
      .threadTitles(projectId)
      .filter((t) => t.id !== except)
      .map((t) => t.title),
  );
}

export interface TitleMonitorDeps {
  store: Pick<Store, "listThreads" | "getThread">;
  tmux: {
    listWindows(): Promise<{ name: string; paneId?: string; panePid?: number; paneDead: boolean }[]>;
    panePaths?(): Promise<Map<string, string>>;
  };
  /** Apply an automatic title (ThreadService.autoTitle: never over a user title, unique in the project). */
  autoTitle(threadId: string, title: string, source: Extract<TitleSource, "job">): void;
  paneInspector?: PaneInspector;
  home?: string;
  /** Default 3000 ms; 0 disables the timer (call check()). */
  intervalMs?: number;
  log?: (message: string, err?: unknown) => void;
}

/** Keeps terminal tabs titled after what runs in them (job titles). */
export class TitleMonitor {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: TitleMonitorDeps) {}

  start(): void {
    const every = this.deps.intervalMs ?? 3000;
    if (every <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.check(), every);
    (this.timer as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  check(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.pass()
      .catch((err) => this.deps.log?.("title monitor pass failed", err))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async pass(): Promise<void> {
    const automatic = (t: Thread) => t.kind === "terminal" && !t.unmanaged && t.titleSource !== "user";
    if (!this.deps.store.listThreads().some(automatic)) return;
    const windows = new Map((await this.deps.tmux.listWindows()).map((w) => [w.name, w] as const));
    const paths = (await this.deps.tmux.panePaths?.().catch(() => undefined)) ?? new Map<string, string>();
    const inspect = this.deps.paneInspector ?? foregroundInspector;
    const all = this.deps.store.listThreads();
    /** How many threads of a project have a title: autoTitle looks this up again when there is something to change. */
    const titles = new Map<string, number>();
    const key = (t: Thread, title: string) => `${t.projectId}\t${title}`;
    const count = (t: Thread, by: number) => titles.set(key(t, t.title), (titles.get(key(t, t.title)) ?? 0) + by);
    for (const t of all) count(t, 1);
    for (const t of all.filter(automatic)) {
      const win = windows.get(t.tmuxWindow);
      if (!win || win.paneDead || win.panePid === undefined) continue;
      const snap = await inspect(win.panePid).catch(() => undefined);
      if (!snap) continue;
      const job = jobTitle(snap, (win.paneId && paths.get(win.paneId)) || t.cwd, this.deps.home);
      if (!job) continue;
      const others = { has: (title: string) => (titles.get(key(t, title)) ?? 0) > (title === t.title ? 1 : 0) };
      if (t.titleSource === "job" && uniqueTitle(job.title, others) === t.title) continue; // the usual case
      const current = this.deps.store.getThread(t.id);
      // claude in the foreground: its first prompt's title stays.
      if (!current || current.titleSource === "user" || (job.claude && current.titleSource === "prompt")) continue;
      this.deps.autoTitle(t.id, job.title, "job");
      // The next thread may take the title this one gave up.
      count(t, -1);
      count(this.deps.store.getThread(t.id) ?? t, 1);
    }
  }
}
