/**
 * HTTP/2 transports for APNs.
 *
 * - Http2Transport (default): node:http2, one long-lived session per origin, reconnects
 *   transparently after GOAWAY / socket close / errors. Verified under Bun 1.4.4 by
 *   scripts/probe-http2.ts (TLS+ALPN h2, cert + hostname verification, stream multiplexing).
 * - CurlTransport (fallback): spawns `curl --http2` per request. Secrets (the bearer token)
 *   and the body are passed through curl's `--config -` on stdin, never on argv.
 */
import http2 from "node:http2";
import { spawn } from "node:child_process";

export interface TransportRequest {
  /** `https://host[:port]` */
  origin: string;
  path: string;
  /** Lower-case header names, without pseudo-headers. */
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsTransport {
  request(req: TransportRequest): Promise<TransportResponse>;
  close(): Promise<void>;
}

export class TransportError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "TransportError";
  }
}

export interface Http2TransportOptions {
  /** Extra trusted CA(s) (PEM). Tests only — production uses the system store. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Default per-request timeout. */
  timeoutMs?: number;
  /** Close idle sessions after this many ms without requests (0 = never). Default 0: APNs prefers long-lived connections. */
  idleTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class Http2Transport implements ApnsTransport {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();
  private closed = false;

  constructor(private readonly opts: Http2TransportOptions = {}) {}

  /** Number of sessions opened so far (for tests / diagnostics). */
  connectCount = 0;

  private session(origin: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;

    const s = http2.connect(origin, this.opts.ca ? { ca: this.opts.ca } : {});
    this.connectCount++;
    const forget = () => {
      if (this.sessions.get(origin) === s) this.sessions.delete(origin);
    };
    // Errors surface on the in-flight streams; the session itself is just discarded.
    s.on("error", forget);
    s.on("goaway", () => {
      forget();
      // Let in-flight streams finish, but never start new ones on this session.
      s.close();
    });
    s.on("close", forget);
    if (this.opts.idleTimeoutMs) {
      s.setTimeout(this.opts.idleTimeoutMs, () => {
        forget();
        s.close();
      });
    }
    // Do not keep the process alive just for an idle APNs connection. In-flight requests are
    // kept alive by their own timeout timer.
    s.unref?.();
    this.sessions.set(origin, s);
    return s;
  }

  private abandon(origin: string, s: http2.ClientHttp2Session) {
    if (this.sessions.get(origin) === s) this.sessions.delete(origin);
    if (!s.closed && !s.destroyed) s.close();
  }

  request(req: TransportRequest): Promise<TransportResponse> {
    if (this.closed) return Promise.reject(new TransportError("transport closed", "ECLOSED"));
    return new Promise((resolve, reject) => {
      let session: http2.ClientHttp2Session;
      try {
        session = this.session(req.origin);
      } catch (e) {
        reject(new TransportError(`connect failed: ${(e as Error).message}`, (e as NodeJS.ErrnoException).code));
        return;
      }
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const stream = session.request({ ":method": "POST", ":path": req.path, ...req.headers });
      const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        finish(() => reject(new TransportError(`request timed out after ${timeoutMs}ms`, "ETIMEDOUT")));
        stream.close(http2.constants.NGHTTP2_CANCEL);
        // A stalled stream usually means a half-dead connection (sleep/wake, network change):
        // stop handing this session out so the retry opens a fresh one. Other in-flight streams
        // may still finish; their own timers bound how long the old session lingers.
        this.abandon(req.origin, session);
      }, timeoutMs);

      let status = 0;
      const headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      stream.on("response", (h) => {
        status = Number(h[":status"]);
        for (const [k, v] of Object.entries(h)) {
          if (k.startsWith(":") || v === undefined) continue;
          headers[k] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      });
      stream.on("data", (c: Buffer | string) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
      stream.on("end", () =>
        finish(() => {
          if (status === 0) reject(new TransportError("stream ended without a response", "ENORESPONSE"));
          else resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
        }),
      );
      stream.on("close", () =>
        finish(() => {
          if (status === 0) reject(new TransportError(`stream closed (code ${stream.rstCode ?? "?"})`, "ESTREAMCLOSED"));
          else resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
        }),
      );
      stream.on("error", (e: NodeJS.ErrnoException) => finish(() => reject(new TransportError(e.message, e.code))));
      stream.end(req.body);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      all.map(
        (s) =>
          new Promise<void>((resolve) => {
            if (s.closed || s.destroyed) return resolve();
            const t = setTimeout(() => {
              s.destroy();
              resolve();
            }, 2000);
            s.close(() => {
              clearTimeout(t);
              resolve();
            });
          }),
      ),
    );
  }
}

export interface CurlTransportOptions {
  curlPath?: string;
  /** Extra CA bundle file (PEM path). Tests only. */
  caFile?: string;
  timeoutMs?: number;
}

/** Quote a value for curl's config-file syntax. */
function curlQuote(v: string): string {
  if (/[\r\n]/.test(v)) throw new TransportError("header values must not contain newlines", "EINVAL");
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Fallback transport: one `curl --http2` process per request. Slower (new TLS handshake each
 * time) but independent of the runtime's http2 implementation.
 */
export class CurlTransport implements ApnsTransport {
  constructor(private readonly opts: CurlTransportOptions = {}) {}

  request(req: TransportRequest): Promise<TransportResponse> {
    const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const config = [
      `url = ${curlQuote(req.origin + req.path)}`,
      `request = "POST"`,
      ...Object.entries(req.headers).map(([k, v]) => `header = ${curlQuote(`${k}: ${v}`)}`),
      `data-binary = ${curlQuote(req.body)}`,
      ...(this.opts.caFile ? [`cacert = ${curlQuote(this.opts.caFile)}`] : []),
    ].join("\n");
    // `--disable` must be first: it stops curl from reading the user's ~/.curlrc, which could add
    // `fail`, `output`, a proxy, etc. and change behaviour or divert the request.
    const args = ["--disable", "--http2", "--silent", "--show-error", "--include", "--max-time", String(Math.ceil(timeoutMs / 1000)), "--config", "-"];

    return new Promise((resolve, reject) => {
      const child = spawn(this.opts.curlPath ?? "curl", args, { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => out.push(c));
      child.stderr.on("data", (c: Buffer) => err.push(c));
      child.on("error", (e: NodeJS.ErrnoException) => reject(new TransportError(`curl spawn failed: ${e.message}`, e.code)));
      child.on("close", (code) => {
        if (code !== 0) {
          const msg = Buffer.concat(err).toString("utf8").trim().slice(0, 300);
          reject(new TransportError(`curl exited ${code}: ${msg}`, code === 28 ? "ETIMEDOUT" : "ECURL"));
          return;
        }
        try {
          resolve(parseCurlOutput(Buffer.concat(out).toString("utf8")));
        } catch (e) {
          reject(e);
        }
      });
      child.stdin.end(config);
    });
  }

  async close(): Promise<void> {}
}

/** Parse `curl --include` output (status line + headers + body), skipping 1xx blocks. */
export function parseCurlOutput(raw: string): TransportResponse {
  let rest = raw;
  for (;;) {
    const sep = rest.indexOf("\r\n\r\n");
    const head = sep === -1 ? rest : rest.slice(0, sep);
    const body = sep === -1 ? "" : rest.slice(sep + 4);
    const lines = head.split("\r\n");
    const m = /^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] ?? "");
    if (!m) throw new TransportError("unparseable curl output", "EPARSE");
    const status = Number(m[1]);
    if (status >= 100 && status < 200 && sep !== -1) {
      rest = body;
      continue;
    }
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return { status, headers, body };
  }
}
