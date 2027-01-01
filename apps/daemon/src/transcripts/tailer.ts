/**
 * TranscriptTailer (ADR 0001 D2, D7, D23, D24).
 *
 * Watches the projects root (`$CCX_CLAUDE_PROJECTS_DIR`, default `~/.claude/projects`), and what the daemon writes of
 * other agents in the same form (codex/history.ts):
 *   <slug>/<sid>.jsonl, <slug>/<sid>/subagents/**\/agent-<id>.jsonl, …/agent-<id>.meta.json
 * plus background-shell `.output` files registered from `toolUseResult.backgroundOutputPath`.
 *
 * - Change sources: recursive fs.watch (FSEvents on macOS) and a periodic rescan as a safety net.
 *   Each file is read after a short per-file debounce; a read in flight coalesces further events.
 * - Reading: byte offset + partial-line buffer (FileTail). Rotation (new inode) or truncation restarts
 *   from 0; lines whose uuid was already emitted are skipped, so a rewrite never duplicates messages.
 * - Start position: files that exist when the tailer starts are tailed from EOF (history is served by
 *   page()); files created afterwards are read from byte 0.
 * - Discovery: the first batch of a main-session file that no thread claims (after a grace period, so a
 *   SessionStart hook can claim it first) is reported once through onNewSession (D10, principle 4).
 */
import {
  closeSync,
  type FSWatcher,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
  statSync,
  watch,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { AgentWorkflow } from "@ccx/protocol";
import {
  TRANSCRIPT_PAGE_DEFAULT,
  TRANSCRIPT_PAGE_MAX,
  type TranscriptMessage,
  type TranscriptMessageOf,
  type TranscriptPage,
} from "@ccx/protocol";
import { folderGate } from "../access";
import { systemClock } from "../clock";
import { CcxError } from "../errors";
import type {
  Clock,
  DiscoveredSession,
  Store,
  TaskNotification,
  TranscriptBatch,
  TranscriptNormalizer,
  TranscriptQuery,
  TranscriptTailer,
  Unsubscribe,
} from "../interfaces";
import { FileTail, TranscriptFileCache } from "./file";
import { DefaultTranscriptNormalizer, normalizeRaw, type ToolResultFact } from "./normalize";
import { pageEntries, pageMessages } from "./page";
import type { ParsedTranscript } from "./parsed";
import {
  classifyTranscriptPath,
  isSafeId,
  parentAgentFromNesting,
  predictProjectDir,
  type TranscriptFileRef,
} from "./paths";
import { nextTurn, WorkSlice } from "./slices";

/** TranscriptBatch plus the facts AgentTracker needs (line timestamps, toolUseResult ids). */
export interface TailBatch extends TranscriptBatch {
  /** Notifications with the timestamp of the line they came from. */
  timedNotifications: { notification: TaskNotification; ts?: number }[];
  toolResults: (ToolResultFact & { ts?: number })[];
  /** First `cwd` seen in the batch. */
  cwd?: string;
  /** True when this batch re-reads a replaced/truncated file. */
  reset: boolean;
  /** The file was first seen after the tailer started (read from byte 0). */
  newFile: boolean;
  /** A large read is emitted in parts: another batch follows, after the event loop had a turn. */
  more: boolean;
}

/** `agent-<id>.meta.json` content (D19, D23: rewritten in place, re-read on change). */
export interface AgentMetaUpdate {
  sessionId: string;
  agentId: string;
  path: string;
  /** Sibling `agent-<id>.jsonl`. */
  transcriptPath: string;
  parentAgentId?: string;
  meta: {
    toolUseId?: string;
    description?: string;
    agentType?: string;
    finished?: boolean;
    stoppedByUser?: boolean;
    workflow?: AgentWorkflow;
  };
}

/** Background shell `.output` trailer `[exited with code N]` / `[killed]` (D20 last resort). */
export interface ShellTrailer {
  sessionId: string;
  backgroundTaskId: string;
  path: string;
  exitCode?: number;
  killed: boolean;
}

export interface TailerOptions {
  /** resolveClaudeProjectsDir(env). */
  projectsDir: string;
  /**
   * Folders of transcripts the daemon writes itself, laid out in the same way (codex/history.ts). Their sessions are
   * all known: none is discovered there.
   */
  ownDirs?: readonly string[];
  /** Thread/session lookups for page() and the "claimed" check. */
  store: Pick<Store, "getThread" | "getSession">;
  clock?: Clock;
  normalizer?: TranscriptNormalizer;
  log?: (message: string, err?: unknown) => void;
  /** Recursive fs.watch on the projects root. Default true. */
  watch?: boolean;
  /**
   * Poll period (ms); 0 disables. Each tick re-checks the files of tracked sessions, predicted paths and shell
   * outputs (cheap). Default 2000.
   */
  pollIntervalMs?: number;
  /**
   * Period (ms) of the full tree rescan (every project dir, every .jsonl), the safety net for missed watch
   * events. Default 30 000 while the recursive watch runs, else every poll tick (perf: with thousands of old
   * sessions a 2 s full rescan cost ~1 % CPU at idle, docs/perf/daemon.md).
   */
  fullScanIntervalMs?: number;
  /** Per-file debounce after a change (ms). Default 50. */
  debounceMs?: number;
  /** Delay before reporting an unclaimed session (ms), so SessionStart can claim it. Default 1500. */
  newSessionGraceMs?: number;
  /** Default: a Session row exists. */
  isClaimed?: (sessionId: string) => boolean;
  /** Subagent dirs are rescanned only for sessions whose main file changed this recently. Default 6 h. */
  activeWindowMs?: number;
  /**
   * At start, unclaimed main sessions written this recently are reported through onNewSession right away (a session
   * started in another terminal while the daemon was down), not only after their next append. Default 30 min; 0 off.
   */
  recentDiscoveryMs?: number;
}

interface Tracked {
  ref: TranscriptFileRef;
  tail?: FileTail;
  seen: Set<string>;
  /** Last compact_boundary message (summary folding across batches). */
  lastBoundary?: TranscriptMessageOf<"compact_boundary">;
  timer?: ReturnType<typeof setTimeout>;
  reading: boolean;
  dirty: boolean;
  newFile: boolean;
  /** meta.json signature (size:mtime). */
  metaSig?: string;
  /** What the parts of a read that is still going on said about the session. */
  part?: Pick<TailBatch, "cwd" | "meta" | "reset">;
}

interface ShellWatch {
  sessionId: string;
  backgroundTaskId: string;
  path: string;
  since: number;
  lastSize: number;
}

/** Read, parsed and emitted without a pause (bytes): one or two milliseconds. */
const STEP_BYTES = 256 << 10;
const SHELL_WATCH_MAX_MS = 24 * 3600_000;
const TRAILER_RE = /\[(?:exited with code (-?\d+)|(killed))\]\s*$/;

/** Written within `windowMs` before now (a clock a minute behind the file system still counts). */
const isRecent = (ageMs: number, windowMs: number): boolean => ageMs >= -60_000 && ageMs <= windowMs;

const unref = (t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void => {
  (t as { unref?: () => void }).unref?.();
};

export class DefaultTranscriptTailer implements TranscriptTailer {
  readonly projectsDir: string;
  private readonly roots: readonly string[];
  readonly cache: TranscriptFileCache;
  private readonly normalizer: TranscriptNormalizer;
  private readonly clock: Clock;
  private readonly log: (message: string, err?: unknown) => void;
  private readonly opts: Required<
    Pick<
      TailerOptions,
      | "debounceMs"
      | "pollIntervalMs"
      | "fullScanIntervalMs"
      | "newSessionGraceMs"
      | "activeWindowMs"
      | "recentDiscoveryMs"
    >
  > & {
    watch: boolean;
  };
  private readonly isClaimed: (sessionId: string) => boolean;
  private readonly store: TailerOptions["store"];

  private readonly files = new Map<string, Tracked>();
  private readonly shells = new Map<string, ShellWatch>();
  private readonly trackedSessions = new Set<string>();
  private readonly predicted = new Set<string>();
  private readonly located = new Map<string, string>();
  private readonly discovered = new Set<string>();
  private readonly pendingDiscovery = new Map<string, ReturnType<typeof setTimeout>>();
  /** Files with more to read, one step of one file per turn of the event loop. */
  private readonly backlog: Tracked[] = [];
  private pump?: ReturnType<typeof setImmediate>;

  private readonly batchListeners = new Set<(b: TailBatch) => void>();
  private readonly sessionListeners = new Set<(s: DiscoveredSession) => void>();
  private readonly metaListeners = new Set<(m: AgentMetaUpdate) => void>();
  private readonly shellListeners = new Set<(t: ShellTrailer) => void>();

  private watchers: FSWatcher[] = [];
  private poller?: ReturnType<typeof setInterval>;
  private running = false;
  private scanning = false;
  private initialScanDone = false;
  private startedAt = 0;

  constructor(opts: TailerOptions) {
    this.projectsDir = opts.projectsDir;
    this.roots = [opts.projectsDir, ...(opts.ownDirs ?? [])];
    this.store = opts.store;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.normalizer = opts.normalizer ?? new DefaultTranscriptNormalizer({ log: (m) => this.log(m) });
    this.cache = new TranscriptFileCache(this.normalizer);
    this.opts = {
      watch: opts.watch ?? true,
      debounceMs: opts.debounceMs ?? 50,
      pollIntervalMs: opts.pollIntervalMs ?? 2000,
      fullScanIntervalMs: opts.fullScanIntervalMs ?? 30_000,
      newSessionGraceMs: opts.newSessionGraceMs ?? 1500,
      activeWindowMs: opts.activeWindowMs ?? 6 * 3600_000,
      recentDiscoveryMs: opts.recentDiscoveryMs ?? 30 * 60_000,
    };
    this.isClaimed = opts.isClaimed ?? ((id) => this.store.getSession(id) !== undefined);
  }

  // --- lifecycle ---------------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.initialScanDone = false;
    this.startedAt = this.clock.now();
    this.scan();
    this.initialScanDone = true;
    for (const root of this.opts.watch ? this.roots : []) {
      try {
        const watcher = watch(root, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          this.touch(join(root, filename.toString()));
        });
        watcher.on("error", (err) => this.log("transcript watcher error; relying on rescans", err));
        this.watchers.push(watcher);
      } catch (err) {
        // Projects dir missing (claude never ran) or watch unsupported: the rescan still works.
        this.log(`cannot watch ${root}; relying on rescans`, err);
      }
    }
    if (this.opts.pollIntervalMs > 0) {
      let lastFull = this.clock.now();
      this.poller = setInterval(() => {
        const now = this.clock.now();
        // Without a working watch, every tick is a full rescan (as before).
        if (this.watchers.length < this.roots.length || now - lastFull >= this.opts.fullScanIntervalMs) {
          lastFull = now;
          this.scanInTurns().catch((err) => this.log("transcript rescan failed", err));
        } else this.quickScan();
      }, this.opts.pollIntervalMs);
      unref(this.poller);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const w of this.watchers.splice(0)) w.close();
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
    for (const f of this.files.values()) if (f.timer) clearTimeout(f.timer);
    if (this.pump) clearImmediate(this.pump);
    this.pump = undefined;
    for (const f of this.backlog.splice(0)) f.reading = false;
    for (const t of this.pendingDiscovery.values()) clearTimeout(t);
    this.pendingDiscovery.clear();
  }

  // --- listeners ---------------------------------------------------------------------------------

  onBatch(listener: (batch: TranscriptBatch) => void): Unsubscribe {
    return this.onTailBatch(listener);
  }

  onTailBatch(listener: (batch: TailBatch) => void): Unsubscribe {
    this.batchListeners.add(listener);
    return () => this.batchListeners.delete(listener);
  }

  onNewSession(listener: (session: DiscoveredSession) => void): Unsubscribe {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  onAgentMeta(listener: (meta: AgentMetaUpdate) => void): Unsubscribe {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  }

  onShellTrailer(listener: (t: ShellTrailer) => void): Unsubscribe {
    this.shellListeners.add(listener);
    return () => this.shellListeners.delete(listener);
  }

  // --- tracking ----------------------------------------------------------------------------------

  track(sessionId: string, hint: { transcriptPath?: string; cwd?: string; threadId?: string } = {}): void {
    if (!isSafeId(sessionId)) return;
    this.trackedSessions.add(sessionId);
    if (hint.transcriptPath) {
      const ref = this.classify(hint.transcriptPath);
      if (ref?.kind === "main" && ref.sessionId === sessionId) {
        this.touch(hint.transcriptPath);
        this.scanSessionDir(dirname(hint.transcriptPath), sessionId);
        return;
      }
    }
    const known = this.located.get(sessionId);
    if (known) {
      this.touch(known);
      return;
    }
    if (hint.cwd) {
      // Arm early: the file will appear in the cwd's project dir (D2: prediction only, never decoding).
      const p = join(predictProjectDir(this.projectsDir, hint.cwd), `${sessionId}.jsonl`);
      this.predicted.add(p);
      this.touch(p);
    }
    void this.locate(sessionId)
      .then((p) => {
        if (p) this.touch(p);
      })
      .catch((err) => this.log(`locate ${sessionId} failed`, err));
  }

  /** Watch a background shell's `.output` for its trailer (D23: path from toolUseResult). */
  watchShellOutput(sessionId: string, backgroundTaskId: string, path: string): void {
    if (this.shells.has(path)) return;
    this.shells.set(path, { sessionId, backgroundTaskId, path, since: this.clock.now(), lastSize: -1 });
    this.checkShell(path);
  }

  /** D2: glob(<projects>/*\/<sid>.jsonl). Exactly one hit; duplicates → CcxError("conflict"). */
  async locate(sessionId: string): Promise<string | undefined> {
    if (!isSafeId(sessionId)) throw new CcxError("bad_request", `invalid session id "${sessionId}"`);
    const cached = this.located.get(sessionId);
    if (cached && isFile(cached)) return cached;
    const hits: string[] = [];
    for (const dir of this.folders()) {
      const p = join(dir, `${sessionId}.jsonl`);
      if (isFile(p)) hits.push(p);
    }
    if (hits.length > 1) {
      throw new CcxError(
        "conflict",
        `session ${sessionId} exists in ${hits.length} project dirs (D2): ${hits.join(", ")}`,
      );
    }
    const hit = hits[0];
    if (hit) this.located.set(sessionId, hit);
    else this.located.delete(sessionId);
    return hit;
  }

  /** locate() for many sessions: the project folders are listed once. Unknown and duplicate ids are left out. */
  async locateAll(sessionIds: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const missing = new Map<string, string[]>();
    const slice = new WorkSlice();
    for (const id of sessionIds) {
      const cached = this.located.get(id);
      if (cached && isFile(cached)) out.set(id, cached);
      else if (isSafeId(id)) missing.set(`${id}.jsonl`, []);
      await slice.pause();
    }
    if (missing.size === 0) return out;
    for (const dir of this.folders()) {
      for (const name of await readdir(dir).catch(() => [])) missing.get(name)?.push(join(dir, name));
    }
    for (const [name, paths] of missing) {
      const files = paths.filter(isFile);
      const id = name.slice(0, -".jsonl".length);
      if (files.length !== 1) {
        this.located.delete(id);
        continue;
      }
      this.located.set(id, files[0] as string);
      out.set(id, files[0] as string);
    }
    return out;
  }

  /** Subagent transcript of a session (flat or nested under workflows/). */
  async locateSubagent(sessionId: string, agentId: string): Promise<string | undefined> {
    if (!isSafeId(agentId)) throw new CcxError("bad_request", `invalid agent id "${agentId}"`);
    const main = await this.locate(sessionId);
    if (!main) return undefined;
    const root = join(main.slice(0, -".jsonl".length), "subagents");
    const want = `agent-${agentId}.jsonl`;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const ent of readDirEntries(dir)) {
        if (ent.isDirectory()) stack.push(join(dir, ent.name));
        else if (ent.name === want && ent.isFile()) return join(dir, ent.name);
      }
    }
    return undefined;
  }

  /** Whole-file parse (cached) of a session's main transcript. */
  async readSession(sessionId: string): Promise<ParsedTranscript | undefined> {
    const p = await this.locate(sessionId);
    return p ? this.cache.read(p, { sessionId }) : undefined;
  }

  /** Every main-session file (sessionId, path) in one project dir. */
  listProjectSessions(slugDir: string): { sessionId: string; path: string }[] {
    const out: { sessionId: string; path: string }[] = [];
    for (const ent of readDirEntries(slugDir)) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const sessionId = ent.name.slice(0, -".jsonl".length);
      if (isSafeId(sessionId)) out.push({ sessionId, path: join(slugDir, ent.name) });
    }
    return out;
  }

  // --- paging (GET /v1/threads/:id/transcript) ------------------------------------------------

  async page(query: TranscriptQuery): Promise<TranscriptPage> {
    const thread = this.store.getThread(query.threadId);
    if (!thread) throw new CcxError("not_found", `thread ${query.threadId} not found`);
    const limit = query.limit ?? TRANSCRIPT_PAGE_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > TRANSCRIPT_PAGE_MAX) {
      throw new CcxError("bad_request", `limit must be an integer in 1..${TRANSCRIPT_PAGE_MAX}`);
    }
    const sessionId = query.sessionId ?? thread.activeSessionId;
    if (!sessionId) return { threadId: thread.id, sessionId: "", messages: [] };
    if (!isSafeId(sessionId)) throw new CcxError("bad_request", `invalid session id "${sessionId}"`);
    const session = this.store.getSession(sessionId);
    const belongs = session ? session.threadId === thread.id : thread.sessionIds.includes(sessionId);
    if (!belongs) throw new CcxError("not_found", `session ${sessionId} is not part of thread ${thread.id}`);

    const path = await this.pathFor(sessionId, session?.transcriptPath, query.agentId);
    const page: TranscriptPage = { threadId: thread.id, sessionId, messages: [] };
    if (query.agentId !== undefined) page.agentId = query.agentId;
    if (!path) return page; // D4.5: an interactive fork has no file until its first turn.
    const ctx = query.agentId === undefined ? { sessionId } : { sessionId, agentId: query.agentId };
    const opts = query.cursor === undefined ? { limit } : { limit, cursor: query.cursor };
    // The file can be replaced between its parse and the read of the page's lines: then once more.
    for (let attempt = 0; ; attempt++) {
      const whole = attempt === 3;
      const parsed = whole ? await this.cache.readWhole(path, ctx) : await this.cache.read(path, ctx);
      if (!parsed) return page;
      const lines = pageEntries(parsed, opts);
      const messages = whole
        ? lines.entries.map((e) => e.messages ?? [])
        : await this.cache.messages(parsed, lines.entries);
      if (!messages) continue;
      page.messages = pageMessages(parsed, lines.entries, messages);
      if (lines.nextCursor) page.nextCursor = lines.nextCursor;
      return page;
    }
  }

  /** Transcript file of a thread's session (or one of its subagents), checked like `page`. */
  async resolvePath(query: TranscriptQuery): Promise<string | undefined> {
    const thread = this.store.getThread(query.threadId);
    if (!thread) throw new CcxError("not_found", `thread ${query.threadId} not found`);
    const sessionId = query.sessionId ?? thread.activeSessionId;
    if (!sessionId) return undefined;
    if (!isSafeId(sessionId)) throw new CcxError("bad_request", `invalid session id "${sessionId}"`);
    const session = this.store.getSession(sessionId);
    const belongs = session ? session.threadId === thread.id : thread.sessionIds.includes(sessionId);
    if (!belongs) throw new CcxError("not_found", `session ${sessionId} is not part of thread ${thread.id}`);
    return this.pathFor(sessionId, session?.transcriptPath, query.agentId);
  }

  /** Where the line with `uuid` probably is in the transcript at `path`; undefined when it was not parsed lately. */
  lineHint(path: string, uuid: string): { start: number; length: number } | undefined {
    return this.cache.place(path, uuid);
  }

  private async pathFor(sessionId: string, known: string | undefined, agentId: string | undefined) {
    if (agentId !== undefined) return this.locateSubagent(sessionId, agentId);
    return known && isFile(known) && this.classify(known) ? known : this.locate(sessionId);
  }

  private classify(path: string): TranscriptFileRef | undefined {
    for (const root of this.roots) {
      const ref = classifyTranscriptPath(root, path);
      if (ref) return ref;
    }
    return undefined;
  }

  /** The folders that have main transcripts. */
  private *folders(): Generator<string> {
    for (const root of this.roots) for (const slug of listDirs(root)) yield join(root, slug);
  }

  // --- scanning ----------------------------------------------------------------------------------

  /** One rescan of the tree. Exposed for tests. */
  scan(): void {
    const steps = this.scanSteps();
    while (!steps.next().done);
  }

  /** The poll timer's rescan: thousands of files, a few milliseconds at a time. */
  private async scanInTurns(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const slice = new WorkSlice();
      for (const _ of this.scanSteps()) {
        if (slice.used) await slice.pause();
        if (!this.running) return;
      }
    } finally {
      this.scanning = false;
    }
  }

  /** A rescan that can be paused after every transcript. */
  private *scanSteps(): Generator<void> {
    const now = this.clock.now();
    for (const slugDir of this.folders()) {
      for (const ent of readDirEntries(slugDir)) {
        if (ent.isFile() && ent.name.endsWith(".jsonl")) {
          const path = join(slugDir, ent.name);
          const st = this.touch(path);
          const sessionId = ent.name.slice(0, -".jsonl".length);
          const active =
            this.trackedSessions.has(sessionId) || (st !== undefined && now - st.mtimeMs < this.opts.activeWindowMs);
          if (active) this.scanSessionDir(slugDir, sessionId);
          yield;
        }
      }
    }
    for (const p of this.predicted) if (isFile(p)) this.touch(p);
    for (const path of this.shells.keys()) this.checkShell(path);
  }

  /** Between full rescans: only files of tracked sessions, predicted paths and shell outputs. */
  quickScan(): void {
    for (const [path, f] of this.files) if (this.trackedSessions.has(f.ref.sessionId)) this.touch(path);
    for (const p of this.predicted) if (isFile(p)) this.touch(p);
    for (const path of this.shells.keys()) this.checkShell(path);
  }

  /** Flush: read every tracked file now (no debounce). Exposed for tests. */
  async flush(): Promise<void> {
    for (const f of this.files.values()) {
      if (f.timer) clearTimeout(f.timer);
      f.timer = undefined;
      this.readNow(f);
    }
    while (this.backlog.length > 0) await nextTurn();
    for (const path of this.shells.keys()) this.checkShell(path);
  }

  private scanSessionDir(slugDir: string, sessionId: string): void {
    const stack = [join(slugDir, sessionId, "subagents")];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const ent of readDirEntries(dir)) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) stack.push(p);
        else if (ent.isFile()) this.touch(p);
      }
    }
  }

  /** A path changed (watch event, scan hit, or track()). */
  /** Returns the file's stat when it is a transcript file (scan uses it for the "active" check). */
  private touch(path: string): Stats | undefined {
    let f = this.files.get(path);
    let st: Stats | undefined;
    if (f) {
      // Cheap skip for rescans: nothing changed since the last read.
      st = safeStat(path);
      if (!st) return undefined;
      if (f.tail && !f.dirty && !f.timer && st.size === f.tail.offset && st.ino === f.tail.inode) {
        this.cache.changed(path, st);
        return st;
      }
      if (f.ref.kind === "meta" && f.metaSig === `${st.size}:${st.mtimeMs}`) return st;
    } else {
      const ref = this.classify(path);
      if (!ref) return undefined;
      st = safeStat(path);
      if (!st?.isFile()) return undefined;
      // Existing before start → tail from EOF (history comes from page()); created later → from byte 0.
      const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      const fromStart = this.initialScanDone && born >= this.startedAt - 1000;
      f = { ref, seen: new Set(), reading: false, dirty: false, newFile: fromStart };
      if (ref.kind === "meta") {
        if (!fromStart) f.metaSig = `${st.size}:${st.mtimeMs}`;
      } else {
        f.tail = new FileTail(path, fromStart ? 0 : st.size, st.ino);
      }
      this.files.set(path, f);
      if (ref.kind === "main") this.located.set(ref.sessionId, path);
      // Written shortly before the daemon started (a session begun elsewhere while it was down): report it now.
      if (
        !fromStart &&
        !this.initialScanDone &&
        ref.kind === "main" &&
        this.opts.recentDiscoveryMs > 0 &&
        isRecent(this.clock.now() - st.mtimeMs, this.opts.recentDiscoveryMs)
      ) {
        this.maybeDiscover(f, { cwd: undefined, meta: [] });
      }
      if (!fromStart) return st;
    }
    this.schedule(f);
    return st;
  }

  private schedule(f: Tracked): void {
    if (!this.running) return;
    if (f.timer) clearTimeout(f.timer);
    f.timer = setTimeout(() => {
      f.timer = undefined;
      this.readNow(f);
    }, this.opts.debounceMs);
    unref(f.timer);
  }

  private readNow(f: Tracked): void {
    if (f.reading) {
      f.dirty = true;
      return;
    }
    f.reading = true;
    this.step(f);
  }

  /** One bounded step. The rest of a large read follows in later turns of the event loop. */
  private step(f: Tracked): void {
    let more = false;
    try {
      do {
        f.dirty = false;
        if (f.ref.kind === "meta") this.readMeta(f);
        else more = this.readLines(f);
      } while (f.dirty && !more);
    } catch (err) {
      this.log(`transcript read failed: ${f.ref.path}`, err);
    }
    if (more && this.running) {
      this.backlog.push(f);
      this.pump ??= setImmediate(() => this.drain());
    } else f.reading = false;
  }

  private drain(): void {
    this.pump = undefined;
    const f = this.backlog.shift();
    if (f) this.step(f);
    if (this.backlog.length > 0) this.pump ??= setImmediate(() => this.drain());
  }

  /** Read, normalise and emit up to STEP_BYTES of what was appended. true: there is more. */
  private readLines(f: Tracked): boolean {
    const tail = f.tail as FileTail;
    const r = tail.read(STEP_BYTES);
    const more = r.more === true;
    if (r.dropped > 0) this.log(`transcript: dropped ${r.dropped} oversized line(s) in ${f.ref.path}`);
    if (r.reset) this.log(`transcript: ${f.ref.path} was replaced or truncated; re-reading`);
    if (r.lines.length === 0 && !f.part && !more) return false;
    const ctx =
      f.ref.agentId === undefined
        ? { sessionId: f.ref.sessionId }
        : { sessionId: f.ref.sessionId, agentId: f.ref.agentId };
    const batch: TailBatch = {
      path: f.ref.path,
      sessionId: f.ref.sessionId,
      messages: [],
      meta: [],
      notifications: [],
      timedNotifications: [],
      toolResults: [],
      reset: r.reset || f.part?.reset === true,
      newFile: f.newFile,
      more,
    };
    if (f.ref.agentId) batch.agentId = f.ref.agentId;
    for (const raw of r.lines) {
      const n = normalizeRaw(this.normalizer, raw, ctx);
      if (!n) continue;
      const line = n.line;
      const uuid = line.chain?.uuid;
      if (uuid) {
        if (f.seen.has(uuid)) continue;
        f.seen.add(uuid);
      }
      if (line.cwd && batch.cwd === undefined) batch.cwd = line.cwd;
      for (const m of line.messages) {
        batch.messages.push(m);
        if (m.kind === "compact_boundary") f.lastBoundary = m;
      }
      if (line.compactSummary) this.foldSummary(f, batch.messages, line.compactSummary);
      batch.meta.push(...line.meta);
      for (const n2 of line.notifications) {
        batch.notifications.push(n2);
        batch.timedNotifications.push(line.ts === undefined ? { notification: n2 } : { notification: n2, ts: line.ts });
      }
      for (const t of line.toolResults) batch.toolResults.push(line.ts === undefined ? t : { ...t, ts: line.ts });
    }
    const empty =
      batch.messages.length === 0 &&
      batch.meta.length === 0 &&
      batch.notifications.length === 0 &&
      batch.toolResults.length === 0;
    // The last part always goes out: listeners may have waited for it.
    if (!empty || (f.part && !more)) this.emit(this.batchListeners, batch);
    if (more || f.part) {
      f.part ??= { cwd: undefined, meta: [], reset: batch.reset };
      f.part.cwd ??= batch.cwd;
      f.part.reset ||= batch.reset;
      f.part.meta.push(...batch.meta.filter((m) => m.kind === "derived_from"));
    }
    if (more) return true;
    if (f.ref.kind === "main") this.maybeDiscover(f, f.part ?? batch);
    f.part = undefined;
    return false;
  }

  private foldSummary(
    f: Tracked,
    batchMessages: TranscriptMessage[],
    s: { boundaryUuid?: string; text: string; truncated: boolean },
  ): void {
    const b = f.lastBoundary;
    if (!b || (s.boundaryUuid && s.boundaryUuid !== b.uuid)) return;
    const folded: TranscriptMessageOf<"compact_boundary"> = { ...b, summary: s.text };
    if (s.truncated) folded.truncated = true;
    const i = batchMessages.lastIndexOf(b);
    // Same batch: replace in place. Later batch: re-send the boundary (clients upsert by uuid + kind).
    if (i >= 0) batchMessages[i] = folded;
    else batchMessages.push(folded);
    f.lastBoundary = folded;
  }

  private maybeDiscover(f: Tracked, batch: Pick<TailBatch, "cwd" | "meta">): void {
    const sessionId = f.ref.sessionId;
    if (this.discovered.has(sessionId) || this.pendingDiscovery.has(sessionId)) return;
    if (!classifyTranscriptPath(this.projectsDir, f.ref.path)) return;
    const fire = () => {
      this.pendingDiscovery.delete(sessionId);
      if (this.discovered.has(sessionId) || this.isClaimed(sessionId)) {
        this.discovered.add(sessionId);
        return;
      }
      this.discovered.add(sessionId);
      const d: DiscoveredSession = { sessionId, path: f.ref.path };
      const cwd = batch.cwd;
      if (cwd) d.cwd = cwd;
      const derived = batch.meta.flatMap((m) => (m.kind === "derived_from" ? m.sessions : []));
      if (derived.length > 0) d.derivedFrom = derived;
      this.emit(this.sessionListeners, d);
    };
    if (this.isClaimed(sessionId)) {
      this.discovered.add(sessionId);
      return;
    }
    if (this.opts.newSessionGraceMs <= 0) {
      fire();
      return;
    }
    const t = setTimeout(fire, this.opts.newSessionGraceMs);
    unref(t);
    this.pendingDiscovery.set(sessionId, t);
  }

  private readMeta(f: Tracked): void {
    const st = safeStat(f.ref.path);
    if (!st) return;
    const sig = `${st.size}:${st.mtimeMs}`;
    if (sig === f.metaSig) return;
    const update = readAgentMeta(f.ref);
    if (!update) return; // being rewritten; the next event re-reads it
    f.metaSig = sig;
    this.emit(this.metaListeners, update);
  }

  private checkShell(path: string): void {
    const s = this.shells.get(path);
    if (!s) return;
    if (this.clock.now() - s.since > SHELL_WATCH_MAX_MS || !folderGate().mayTouch(path)) {
      this.shells.delete(path);
      return;
    }
    let st: Stats;
    try {
      st = lstatSync(path);
    } catch {
      return;
    }
    // tasks/<agentId>.output are symlinks to agent transcripts: never shells (D23).
    if (st.isSymbolicLink()) {
      this.shells.delete(path);
      return;
    }
    if (!st.isFile() || st.size === s.lastSize) return;
    s.lastSize = st.size;
    const tailText = readTail(path, 512);
    const m = TRAILER_RE.exec(tailText);
    if (!m) return;
    this.shells.delete(path);
    const t: ShellTrailer = {
      sessionId: s.sessionId,
      backgroundTaskId: s.backgroundTaskId,
      path,
      killed: m[2] !== undefined,
    };
    if (m[1] !== undefined) t.exitCode = Number(m[1]);
    this.emit(this.shellListeners, t);
  }

  private emit<T>(listeners: Set<(v: T) => void>, value: T): void {
    for (const l of listeners) {
      try {
        l(value);
      } catch (err) {
        this.log("transcript listener failed", err);
      }
    }
  }
}

/** Parse an `agent-<id>.meta.json` (D19/D23); undefined while it is being rewritten or malformed. */
export function readAgentMeta(ref: TranscriptFileRef): AgentMetaUpdate | undefined {
  if (ref.kind !== "meta" || !ref.agentId) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readSmall(ref.path, 1 << 20));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const meta: AgentMetaUpdate["meta"] = {};
  if (typeof o.toolUseId === "string") meta.toolUseId = o.toolUseId;
  if (typeof o.description === "string") meta.description = o.description;
  if (typeof o.agentType === "string") meta.agentType = o.agentType;
  if (typeof o.finished === "boolean") meta.finished = o.finished;
  if (typeof o.stoppedByUser === "boolean") meta.stoppedByUser = o.stoppedByUser;
  const run = workflowRun(ref);
  if (run) {
    const name = workflowName(ref, run);
    meta.workflow = {
      id: run,
      ...(name ? { name } : {}),
      ...(typeof o.workflowPhase === "string" && o.workflowPhase.trim() ? { phase: o.workflowPhase.trim() } : {}),
    };
  }
  const update: AgentMetaUpdate = {
    sessionId: ref.sessionId,
    agentId: ref.agentId,
    path: ref.path,
    transcriptPath: ref.path.replace(/\.meta\.json$/, ".jsonl"),
    meta,
  };
  const parent = parentAgentFromNesting(ref.nesting);
  if (parent && parent !== ref.agentId) update.parentAgentId = parent;
  return update;
}

/** The workflow run an agent's folder is of: `subagents/workflows/<run>/`. */
function workflowRun(ref: TranscriptFileRef): string | undefined {
  const at = ref.nesting?.lastIndexOf("workflows") ?? -1;
  return at < 0 ? undefined : ref.nesting?.[at + 1];
}

/** Run id → name. Claude Code saves a run's script as `<session>/workflows/scripts/<name>-<run>.js`. */
const workflowNames = new Map<string, string>();

function workflowName(ref: TranscriptFileRef, run: string): string | undefined {
  const known = workflowNames.get(run);
  if (known !== undefined) return known;
  const session = ref.path.slice(0, ref.path.lastIndexOf(`${sep}subagents${sep}workflows${sep}`));
  const end = `-${run}.js`;
  try {
    const file = readdirSync(join(session, "workflows", "scripts")).find((f) => f.endsWith(end));
    if (!file) return undefined;
    const name = file.slice(0, -end.length);
    workflowNames.set(run, name);
    return name;
  } catch {
    return undefined;
  }
}

// --- fs helpers ---------------------------------------------------------------------------------

function safeStat(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function isFile(path: string): boolean {
  return safeStat(path)?.isFile() === true;
}

function readDirEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listDirs(dir: string): string[] {
  return readDirEntries(dir)
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}

function readSmall(path: string, max: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(max);
    const got = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, got).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readTail(path: string, bytes: number): string {
  const st = safeStat(path);
  if (!st) return "";
  const fd = openSync(path, "r");
  try {
    const len = Math.min(bytes, st.size);
    const buf = Buffer.allocUnsafe(len);
    const got = readSync(fd, buf, 0, len, st.size - len);
    return buf.subarray(0, got).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
