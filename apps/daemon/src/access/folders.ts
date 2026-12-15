/**
 * macOS privacy folders (TCC "Files and Folders"): ~/Desktop, ~/Documents, ~/Downloads, iCloud Drive and other
 * volumes. The first access to one of them by a process without a grant shows "… would like to access files in
 * your Desktop folder" and the syscall blocks until the user answers. A stat/readdir/realpath on the daemon's
 * event loop would freeze every request (the app, hooks, the PTY bridge) for as long as the prompt is up.
 *
 * Rules (docs/api-changes-2026-12.md "Folder access"):
 * - Only folders that hold a registered project (or a thread's folder) are ever probed. Anything else under a
 *   protected folder is not touched at all until that folder is known to be accessible.
 * - A probe is a child process (`/bin/ls <folder>`): it inherits the daemon's responsibility, so its prompt is
 *   the daemon's prompt and its grant is the daemon's grant, but only the child blocks. The daemon waits for it
 *   time-boxed; one probe per folder is in flight at a time and keeps running while the prompt is up.
 * - Synchronous fs work on a path inside a protected folder happens only once that folder answered `ok`
 *   (`mayTouch`). User actions on such a path wait briefly for the probe, then fail with 503 `unavailable` and a
 *   message that says what to allow (`require`). Periodic work (lane scans) skips the folder silently.
 * - GET /v1/health lists `folderAccess` so the macOS app can show an "Allow ccx to access your Desktop folder"
 *   step; POST /v1/folder-access probes again (and is what makes the prompt appear on demand).
 *
 * TCC protects the folders of the *account's* home whatever $HOME says: a daemon started with another HOME (an
 * isolated profile, a test install) still blocks on ~/Desktop of the real account. Both homes are protected
 * (QA 2026-12-15: a daemon with a scratch HOME froze in openat on a claude process's folder under the real ~/Desktop).
 *
 * Not macOS → nothing is protected and every check passes.
 */
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";
import type { FolderAccess as FolderAccessInfo, FolderAccessStatus } from "@ccx/protocol";
import { CcxError } from "../errors";

export type { FolderAccessInfo, FolderAccessStatus };

/** Result of one probe of a folder. */
export type ProbeResult = "ok" | "denied";
/** Lists `folder` in a child process; may take as long as the user leaves the prompt up. */
export type FolderProbe = (folder: string) => { result: Promise<ProbeResult>; cancel(): void };

/** Default probe: `/bin/ls <folder>` (a readdir is what TCC guards). EPERM → denied; anything else → ok. */
export const lsProbe: FolderProbe = (folder) => {
  const proc = Bun.spawn(["/bin/ls", "-1", folder], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  proc.unref();
  const result = (async (): Promise<ProbeResult> => {
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code === 0) return "ok";
    // A missing folder protects nothing; only a refusal is "denied".
    return /operation not permitted/i.test(stderr) ? "denied" : "ok";
  })();
  return {
    result,
    cancel: () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
  };
};

export interface ProtectedFolder {
  path: string;
  kind: FolderAccessInfo["kind"];
}

/** Protected folders of `home` (fixed list; `/Volumes/<name>` is added per path by protectedFolderOf). */
export function homeProtectedFolders(home: string): ProtectedFolder[] {
  return [
    { path: join(home, "Desktop"), kind: "desktop" },
    { path: join(home, "Documents"), kind: "documents" },
    { path: join(home, "Downloads"), kind: "downloads" },
    { path: join(home, "Library", "Mobile Documents"), kind: "icloud" },
  ];
}

function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

/** The protected folder holding `path` (string check only, never touches the disk), else undefined. */
export function protectedFolderOf(path: string, home: string): ProtectedFolder | undefined {
  if (!isAbsolute(path)) return undefined;
  const p = normalize(path);
  for (const folder of homeProtectedFolders(home)) if (inside(p, folder.path)) return folder;
  // Removable and network volumes (the boot volume is never mounted below /Volumes under its own name… except as
  // a symlink to "/", which is not a protected location).
  const m = /^\/Volumes\/([^/]+)(?:\/|$)/.exec(p);
  if (m) return { path: `/Volumes/${m[1]}`, kind: "volume" };
  return undefined;
}

/** What the daemon's sync code asks before touching a path (see the file comment). */
export interface FolderGate {
  /** Synchronous and disk-free: true unless `path` is in a protected folder not (yet) known to be accessible. */
  mayTouch(path: string): boolean;
  /** Probe if needed and wait up to the gate's wait time; throws CcxError("unavailable") when still not allowed. */
  require(path: string): Promise<void>;
}

/** The account's home from the user database (not $HOME); undefined when it cannot be read. */
function accountHomeDir(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

const ALLOW_ALL: FolderGate = { mayTouch: () => true, require: async () => {} };
let current: FolderGate = ALLOW_ALL;

/** The process-wide gate (the daemon installs its FolderAccess on start; tests and non-macOS: allow all). */
export function folderGate(): FolderGate {
  return current;
}

/** Install `gate` (undefined → allow all). Returns the previous one. */
export function setFolderGate(gate: FolderGate | undefined): FolderGate {
  const prev = current;
  current = gate ?? ALLOW_ALL;
  return prev;
}

const LABEL: Record<FolderAccessInfo["kind"], string> = {
  desktop: "Desktop folder",
  documents: "Documents folder",
  downloads: "Downloads folder",
  icloud: "iCloud Drive",
  volume: "volume",
};

/** User-facing message for a folder that is not accessible (used in 503 bodies and logs). */
export function accessMessage(folder: ProtectedFolder, status: FolderAccessStatus): string {
  const what = folder.kind === "volume" ? `the volume ${folder.path}` : `your ${LABEL[folder.kind]}`;
  return status === "denied"
    ? `ccx is not allowed to access ${what}: turn it on in System Settings › Privacy & Security › Files & Folders, then try again`
    : `ccx is waiting for access to ${what}: answer the macOS prompt ("would like to access files in …") and try again`;
}

export interface FolderAccessOptions {
  /** The user's home (default os.homedir()). */
  home?: string;
  /**
   * The account's home from the user database (default os.userInfo().homedir, which ignores $HOME): its privacy
   * folders are protected too. false: only `home`.
   */
  accountHome?: string | false;
  /** false → nothing is protected (default: process.platform === "darwin"). */
  enabled?: boolean;
  /** Paths ccx works in: project roots, thread folders. Only their protected folders are ever probed. */
  registeredPaths: () => readonly string[];
  probe?: FolderProbe;
  /** How long `require` and `refresh` wait for a probe. Default 1500 ms. */
  waitMs?: number;
  /** Re-probe period for folders that are not `ok` (a denied probe returns at once). Default 30 s; 0 = off. */
  recheckMs?: number;
  now?: () => number;
  /** A folder's status changed. */
  onChange?: (info: FolderAccessInfo) => void;
  log?: (message: string, err?: unknown) => void;
}

interface FolderState {
  folder: ProtectedFolder;
  status: FolderAccessStatus | "unknown";
  checkedAt?: number;
  inflight?: { done: Promise<void>; cancel(): void };
}

export class FolderAccess implements FolderGate {
  private readonly homes: string[];
  private readonly enabled: boolean;
  private readonly probeFn: FolderProbe;
  private readonly waitMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, FolderState>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly opts: FolderAccessOptions) {
    const account = opts.accountHome === false ? undefined : (opts.accountHome ?? accountHomeDir());
    this.homes = [...new Set([opts.home ?? homedir(), ...(account ? [account] : [])])];
    this.enabled = opts.enabled ?? process.platform === "darwin";
    this.probeFn = opts.probe ?? lsProbe;
    this.waitMs = opts.waitMs ?? 1500;
    this.now = opts.now ?? Date.now;
  }

  /** Probe every relevant folder (time-boxed by `waitMs`, or `waitMs` given) and start the re-probe timer. */
  async start(waitMs = this.waitMs): Promise<FolderAccessInfo[]> {
    const list = await this.refresh(waitMs);
    const every = this.opts.recheckMs ?? 30_000;
    if (this.enabled && every > 0 && !this.timer && !this.stopped) {
      this.timer = setInterval(() => void this.refresh(0), every);
      this.timer.unref?.();
    }
    return list;
  }

  /** Stop the timer and every probe still waiting for an answer. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const s of this.states.values()) s.inflight?.cancel();
  }

  folderOf(path: string): ProtectedFolder | undefined {
    if (!this.enabled) return undefined;
    for (const home of this.homes) {
      const folder = protectedFolderOf(path, home);
      if (folder) return folder;
    }
    return undefined;
  }

  mayTouch(path: string): boolean {
    const folder = this.folderOf(path);
    return folder === undefined || this.states.get(folder.path)?.status === "ok";
  }

  async require(path: string): Promise<void> {
    const folder = this.folderOf(path);
    if (!folder || this.states.get(folder.path)?.status === "ok") return;
    const state = this.state(folder);
    await this.waitFor([this.probe(state)], this.waitMs);
    if (state.status === "ok") return;
    throw new CcxError("unavailable", accessMessage(folder, state.status === "denied" ? "denied" : "pending"));
  }

  /**
   * (Re)probe the protected folders of the registered paths that are not `ok` (plus `extra` paths), waiting up
   * to `waitMs` for answers. Never throws.
   */
  async refresh(waitMs = this.waitMs, extra: readonly string[] = []): Promise<FolderAccessInfo[]> {
    if (!this.enabled || this.stopped) return this.list();
    const probes: Promise<void>[] = [];
    for (const folder of this.relevant(extra).values()) {
      const state = this.state(folder);
      if (state.status !== "ok") probes.push(this.probe(state));
    }
    await this.waitFor(probes, waitMs);
    return this.list();
  }

  /** Protected folders that hold a registered path, with their status (not probed yet → `pending`). */
  list(): FolderAccessInfo[] {
    if (!this.enabled) return [];
    const counts = new Map<string, number>();
    const folders = this.relevant([], counts);
    return [...folders.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((folder) => this.info(folder, counts.get(folder.path) ?? 0));
  }

  private info(folder: ProtectedFolder, projects: number): FolderAccessInfo {
    const s = this.states.get(folder.path);
    const status: FolderAccessStatus = s?.status === "ok" || s?.status === "denied" ? s.status : "pending";
    return {
      path: folder.path,
      kind: folder.kind,
      status,
      projects,
      ...(s?.checkedAt !== undefined ? { checkedAt: s.checkedAt } : {}),
    };
  }

  private relevant(extra: readonly string[], counts?: Map<string, number>): Map<string, ProtectedFolder> {
    const out = new Map<string, ProtectedFolder>();
    let paths: readonly string[] = [];
    try {
      paths = this.opts.registeredPaths();
    } catch (err) {
      this.opts.log?.("folder access: registered paths unavailable", err);
    }
    for (const path of [...new Set([...paths, ...extra])]) {
      const folder = this.folderOf(path);
      if (!folder) continue;
      out.set(folder.path, folder);
      counts?.set(folder.path, (counts.get(folder.path) ?? 0) + 1);
    }
    return out;
  }

  private state(folder: ProtectedFolder): FolderState {
    let s = this.states.get(folder.path);
    if (!s) {
      s = { folder, status: "unknown" };
      this.states.set(folder.path, s);
    }
    return s;
  }

  /** The in-flight probe of `state`, or a new one. Resolves when the probe answered. */
  private probe(state: FolderState): Promise<void> {
    if (state.inflight) return state.inflight.done;
    if (this.stopped) return Promise.resolve();
    let handle: ReturnType<FolderProbe>;
    try {
      handle = this.probeFn(state.folder.path);
    } catch (err) {
      this.opts.log?.(`folder access: probing ${state.folder.path} failed`, err);
      return Promise.resolve();
    }
    if (state.status === "unknown") state.status = "pending";
    const done = handle.result
      .then(
        (result) => this.settle(state, result),
        (err) => this.opts.log?.(`folder access: probing ${state.folder.path} failed`, err),
      )
      .finally(() => {
        state.inflight = undefined;
      });
    state.inflight = { done, cancel: handle.cancel };
    return done;
  }

  private settle(state: FolderState, result: ProbeResult): void {
    const before = state.status;
    state.status = result;
    state.checkedAt = this.now();
    if (before !== result) {
      this.opts.log?.(`folder access: ${state.folder.path} is ${result}`);
      this.opts.onChange?.(this.info(state.folder, 0));
    }
  }

  private async waitFor(probes: Promise<void>[], ms: number): Promise<void> {
    if (probes.length === 0 || ms <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(probes),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}
