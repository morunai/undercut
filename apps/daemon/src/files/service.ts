/**
 * Files of this Mac for a paired device (another Mac running the app): list a folder (its folder picker), stat a path
 * (resolving a ⌘-clicked Markdown link), read a file (its Markdown reader), and save a file dropped or pasted there
 * (typed into the terminal as a path on this Mac). A paired device can already open a shell here, so none of this
 * gives it access it did not have; it only spares the user typing `ls`, `cat` and `base64` by hand.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { type FileHandle, mkdir, open, readdir, rm, rmdir, stat } from "node:fs/promises";
import { join, normalize, resolve } from "node:path";
import {
  type DirEntry,
  type DirListResponse,
  FS_DOWNLOAD_MAX_BYTES,
  FS_FILE_MAX_BYTES,
  FS_LIST_MAX,
  type PathStatResponse,
  UPLOAD_KEEP_DAYS,
  UPLOAD_MAX_BYTES,
  type UploadResponse,
} from "@ccx/protocol";
import { CcxError } from "../errors";

const THREAD_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An upload's own folder: `<ms>-<8 hex>` (see upload). */
export const UPLOAD_DIR_RE = /^(\d{13})-[0-9a-f]{8}$/;

/** Run `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export interface RemoteFilesOptions {
  /** The daemon user's home (`~`). */
  home: string;
  /** Where uploads go (`$CCX_HOME/uploads`). */
  uploadsDir: string;
  clock?: { now(): number };
  maxUploadBytes?: number;
  maxFileBytes?: number;
  maxDownloadBytes?: number;
  listMax?: number;
}

/** A client path: absolute, or `~` / `~/…` (the daemon user's home). Normalized; relative paths are refused. */
export function resolveClientPath(input: string | null, home: string): string {
  if (input === null || input === "") throw new CcxError("bad_request", "path is required");
  if (input.includes("\0")) throw new CcxError("bad_request", "invalid path");
  let path = input;
  if (path === "~") path = home;
  else if (path.startsWith("~/")) path = join(home, path.slice(2));
  if (!path.startsWith("/")) throw new CcxError("bad_request", "path must be absolute or start with ~");
  const out = normalize(path);
  return out.length > 1 && out.endsWith("/") ? out.slice(0, -1) : out;
}

/** A file name safe to save: its last path component, no control characters, no leading dot, at most 200 bytes. */
export function safeUploadName(input: string | null): string {
  let name = (input ?? "").split(/[/\\]/).pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/^\.+/, "");
  if (name === "") name = "file";
  while (Buffer.byteLength(name) > 200) name = name.slice(0, -1);
  return name;
}

function fsError(err: unknown, path: string): CcxError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new CcxError("not_found", `no such file or folder: ${path}`);
  if (code === "EACCES" || code === "EPERM") return new CcxError("forbidden", `not allowed to read ${path}`);
  return new CcxError("internal", `could not read ${path}`);
}

export class RemoteFiles {
  private readonly home: string;
  private readonly uploadsDir: string;
  private readonly clock: { now(): number };
  private readonly maxUploadBytes: number;
  private readonly maxFileBytes: number;
  private readonly maxDownloadBytes: number;
  private readonly listMax: number;

  constructor(opts: RemoteFilesOptions) {
    this.home = resolve(opts.home);
    this.uploadsDir = resolve(opts.uploadsDir);
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.maxUploadBytes = opts.maxUploadBytes ?? UPLOAD_MAX_BYTES;
    this.maxFileBytes = opts.maxFileBytes ?? FS_FILE_MAX_BYTES;
    this.maxDownloadBytes = opts.maxDownloadBytes ?? FS_DOWNLOAD_MAX_BYTES;
    this.listMax = opts.listMax ?? FS_LIST_MAX;
  }

  path(input: string | null): string {
    return resolveClientPath(input, this.home);
  }

  async list(input: string | null, hidden: boolean): Promise<DirListResponse> {
    const path = this.path(input);
    let dirents: Dirent[];
    try {
      const info = await stat(path);
      if (!info.isDirectory()) throw new CcxError("bad_request", `not a folder: ${path}`);
      dirents = await readdir(path, { withFileTypes: true });
    } catch (err) {
      if (err instanceof CcxError) throw err;
      throw fsError(err, path);
    }
    // Bounded work: at most listMax entries are examined (by name), with a few stats at a time, so a huge folder or
    // links into slow mounts cannot hold the request.
    const visible = dirents
      .filter((d) => hidden || !d.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const truncated = visible.length > this.listMax;
    const picked = visible.slice(0, this.listMax);
    const entries: DirEntry[] = [];
    await eachLimited(picked, 16, async (d) => {
      // stat follows symbolic links: a link to a folder lists as a folder; a broken link is left out.
      const info = await stat(join(path, d.name)).catch(() => undefined);
      if (!info || !(info.isDirectory() || info.isFile())) return;
      const entry: DirEntry = {
        name: d.name,
        kind: info.isDirectory() ? "dir" : "file",
        modifiedAt: Math.round(info.mtimeMs),
      };
      if (info.isFile()) entry.size = info.size;
      if (d.name.startsWith(".")) entry.hidden = true;
      entries.push(entry);
    });
    entries.sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.kind === "dir" ? -1 : 1,
    );
    const res: DirListResponse = { path, home: this.home, entries, truncated };
    if (path !== "/") res.parent = resolve(path, "..");
    return res;
  }

  async stat(input: string | null): Promise<PathStatResponse> {
    const path = this.path(input);
    const info = await stat(path).catch((err: unknown) => {
      throw fsError(err, path);
    });
    if (!(info.isDirectory() || info.isFile())) throw new CcxError("not_found", `not a file or folder: ${path}`);
    return {
      path,
      kind: info.isDirectory() ? "dir" : "file",
      size: info.isFile() ? info.size : 0,
      modifiedAt: Math.round(info.mtimeMs),
    };
  }

  /**
   * The file's bytes with an ETag from its date, size and inode (an editor's atomic save changes them). Read from one
   * open handle, never more than the limit: a file growing meanwhile is cut at what was there when it was opened.
   * `download`: sent from the disk as the client takes it, so a video of any length costs no memory.
   */
  async file(input: string | null, ifNoneMatch: string | null, download = false): Promise<Response> {
    const path = this.path(input);
    // Check the kind before opening: opening a named pipe for reading would wait for a writer forever.
    const kind = await stat(path).catch((err: unknown) => {
      throw fsError(err, path);
    });
    if (!kind.isFile()) throw new CcxError("bad_request", `not a file: ${path}`);
    let handle: FileHandle;
    try {
      handle = await open(path, "r");
    } catch (err) {
      throw fsError(err, path);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new CcxError("bad_request", `not a file: ${path}`);
      const max = download ? this.maxDownloadBytes : this.maxFileBytes;
      if (info.size > max) {
        throw new CcxError("payload_too_large", `larger than ${max} bytes: ${path}`);
      }
      const tag = createHash("sha256").update(`${info.mtimeMs}:${info.size}:${info.ino}`).digest("hex").slice(0, 24);
      const etag = `"${tag}"`;
      const headers = { etag, "cache-control": "no-cache" };
      if (ifNoneMatch?.split(",").some((t) => t.trim() === etag)) {
        return new Response(null, { status: 304, headers });
      }
      if (download) {
        return new Response(Bun.file(path).slice(0, info.size), {
          headers: { ...headers, "content-type": "application/octet-stream" },
        });
      }
      const bytes = new Uint8Array(info.size);
      let at = 0;
      while (at < bytes.length) {
        const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
        if (bytesRead === 0) break;
        at += bytesRead;
      }
      return new Response(bytes.subarray(0, at), {
        headers: { ...headers, "content-type": "application/octet-stream" },
      });
    } catch (err) {
      throw err instanceof CcxError ? err : fsError(err, path);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Save an upload under `uploads/<threadId or "drops">/<time>-<random>/<name>`: a folder of its own keeps the name
   * as given (Claude sees `screenshot.png`, not a random name) without two uploads colliding. Streams to disk and
   * stops (removing what was written) past the size limit.
   */
  async upload(
    nameInput: string | null,
    threadId: string | null,
    body: ReadableStream<Uint8Array> | null,
    declaredLength: number | null,
  ): Promise<UploadResponse> {
    if (threadId !== null && !THREAD_RE.test(threadId)) throw new CcxError("bad_request", "invalid threadId");
    if (declaredLength !== null && declaredLength > this.maxUploadBytes) {
      throw new CcxError("payload_too_large", `uploads are at most ${this.maxUploadBytes} bytes`);
    }
    const name = safeUploadName(nameInput);
    const dir = join(this.uploadsDir, threadId ?? "drops", `${this.clock.now()}-${randomBytes(4).toString("hex")}`);
    const path = join(dir, name);
    const reader = body?.getReader();
    let handle: FileHandle | undefined;
    let size = 0;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      handle = await open(path, "wx", 0o600);
      for (;;) {
        if (!reader) break;
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          throw new CcxError("bad_request", "the upload was interrupted");
        }
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > this.maxUploadBytes) {
          throw new CcxError("payload_too_large", `uploads are at most ${this.maxUploadBytes} bytes`);
        }
        await handle.write(chunk.value);
      }
      await handle.close();
      handle = undefined;
    } catch (err) {
      await reader?.cancel().catch(() => {});
      await handle?.close().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      // A read that broke off is the client's; a disk that failed (full, I/O error) is ours.
      throw err instanceof CcxError ? err : new CcxError("internal", "could not save the upload on this Mac");
    }
    return { path, name, size };
  }

  /**
   * Remove uploads older than UPLOAD_KEEP_DAYS. Only folders this service made (`<13-digit ms>-<8 hex>`) in real
   * group folders (not links) are touched; an emptied group folder is removed only if it is still empty (an upload
   * starting meanwhile keeps it). Returns how many uploads were removed.
   */
  async sweep(keepDays = UPLOAD_KEEP_DAYS): Promise<number> {
    const cutoff = this.clock.now() - keepDays * DAY_MS;
    let removed = 0;
    const groups = await readdir(this.uploadsDir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    for (const group of groups) {
      if (!group.isDirectory()) continue;
      const groupDir = join(this.uploadsDir, group.name);
      const uploads = await readdir(groupDir, { withFileTypes: true }).catch(() => [] as Dirent[]);
      for (const upload of uploads) {
        const m = UPLOAD_DIR_RE.exec(upload.name);
        if (!m || !upload.isDirectory()) continue;
        if (Number(m[1]) < cutoff) {
          await rm(join(groupDir, upload.name), { recursive: true, force: true });
          removed++;
        }
      }
      await rmdir(groupDir).catch(() => {}); // ENOTEMPTY: still in use
    }
    return removed;
  }
}
