/**
 * Audit log (ADR 0002 D16): `$CCX_HOME/audit.jsonl`, one JSON object per line, file mode 0600,
 * append-only, rotated at 10 MiB keeping 5 files. Never contains tokens, pairing codes or headers:
 * every string goes through `redact` before it is written.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Clock } from "../interfaces";

/** File name under $CCX_HOME (ADR 0002 D16, docs/architecture/daemon.md). */
export const AUDIT_FILE_NAME = "audit.jsonl";
export const AUDIT_MAX_BYTES = 10 * 1024 * 1024;
export const AUDIT_KEEP = 5;

/** Who caused the entry. Under the H1 baseline every client uses the one token, so `listener` is the useful part. */
export interface AuditActor {
  credential: "local" | "daemon" | "hook";
  /** Listener class of an HTTP caller: `local` = loopback, `remote` = Tailscale. */
  listener?: "local" | "remote";
  srcIp?: string;
}

export interface AuditEntry {
  /** e.g. `permission.requested`, `permission.decided`, `session.moved`, `hook.rejected`. */
  kind: string;
  actor?: AuditActor;
  threadId?: string;
  [field: string]: unknown;
}

export interface AuditLog {
  /** Never throws; failures go to the log callback of the implementation. */
  write(entry: AuditEntry): void;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /ccx_[A-Za-z0-9_-]{43}/g,
  /ccxd_\S+/g,
  /Bearer\s+\S+/gi,
  /sk-ant-[A-Za-z0-9_-]+/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]+-----/g,
];

/** 0002 D16 redactor (plus the D22 fixture secret shapes). */
export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "<redacted>");
  return out;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

export interface FileAuditLogOptions {
  /** Absolute file path, normally `join(config.home, AUDIT_FILE_NAME)`. */
  path: string;
  clock: Clock;
  maxBytes?: number;
  keep?: number;
  log?: (message: string, err?: unknown) => void;
}

export function auditPath(ccxHome: string): string {
  return join(ccxHome, AUDIT_FILE_NAME);
}

/** Synchronous appends (one `write` = one line, O_APPEND), so concurrent entries never interleave. */
export function createFileAuditLog(opts: FileAuditLogOptions): AuditLog {
  const maxBytes = opts.maxBytes ?? AUDIT_MAX_BYTES;
  const keep = Math.max(1, opts.keep ?? AUDIT_KEEP);
  const rotate = () => {
    rmSync(`${opts.path}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      if (existsSync(`${opts.path}.${i}`)) renameSync(`${opts.path}.${i}`, `${opts.path}.${i + 1}`);
    }
    renameSync(opts.path, `${opts.path}.1`);
  };
  return {
    write(entry) {
      try {
        const line = `${JSON.stringify({ ts: opts.clock.now(), ...(redactDeep(entry) as AuditEntry) })}\n`;
        mkdirSync(dirname(opts.path), { recursive: true, mode: 0o700 });
        let size = -1;
        try {
          size = statSync(opts.path).size;
        } catch {
          size = -1;
        }
        if (size >= 0 && size + line.length > maxBytes) rotate();
        appendFileSync(opts.path, line, { mode: 0o600, flag: "a" });
        if (size < 0 || size + line.length > maxBytes) chmodSync(opts.path, 0o600);
      } catch (err) {
        opts.log?.("audit write failed", err);
      }
    },
  };
}

/** In-memory audit sink for tests and for wiring without a file. */
export class MemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];

  write(entry: AuditEntry): void {
    this.entries.push(redactDeep(entry) as AuditEntry);
  }

  kinds(): string[] {
    return this.entries.map((e) => e.kind);
  }
}
