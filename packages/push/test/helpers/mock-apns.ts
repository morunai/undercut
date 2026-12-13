/** Local HTTP/2 TLS server that mimics the APNs `/3/device/:token` endpoint. */
import http2 from "node:http2";
import { generateSelfSignedCert } from "./selfsigned.ts";

export interface MockRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export type MockReply =
  | { status: number; reason?: string; headers?: Record<string, string> }
  /** Reset the stream without responding. */
  | { action: "reset" }
  /** Destroy the whole session (TCP close) without responding. */
  | { action: "destroy" }
  /** Respond 200 and then send GOAWAY on the session. */
  | { action: "goaway-after" };

export class MockApns {
  readonly certPem: string;
  private readonly keyPem: string;
  private server!: http2.Http2SecureServer;
  readonly requests: MockRequest[] = [];
  private readonly queue: MockReply[] = [];
  sessions = 0;
  origin = "";

  constructor() {
    const { certPem, keyPem } = generateSelfSignedCert();
    this.certPem = certPem;
    this.keyPem = keyPem;
  }

  /** Queue replies; once exhausted, every request gets 200. */
  reply(...r: MockReply[]): this {
    this.queue.push(...r);
    return this;
  }

  async start(): Promise<this> {
    this.server = http2.createSecureServer({ key: this.keyPem, cert: this.certPem, allowHTTP1: false });
    this.server.on("session", (session) => {
      this.sessions++;
      // Deliberate resets/destroys surface as errors on the server side; they are expected.
      session.on("error", () => {});
    });
    this.server.on("stream", (stream: http2.ServerHttp2Stream, h) => {
      stream.on("error", () => {});
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(h)) if (!k.startsWith(":") && v !== undefined) headers[k] = String(v);
        this.requests.push({ method: String(h[":method"]), path: String(h[":path"]), headers, body: Buffer.concat(chunks).toString("utf8") });
        const r = this.queue.shift() ?? { status: 200 };
        if ("action" in r) {
          if (r.action === "reset") stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
          else if (r.action === "destroy") stream.session?.destroy();
          else {
            stream.respond({ ":status": 200, "apns-id": headers["apns-id"] ?? "" });
            stream.end();
            stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR);
          }
          return;
        }
        stream.respond({ ":status": r.status, "apns-id": headers["apns-id"] ?? "", ...(r.headers ?? {}) });
        stream.end(r.reason ? JSON.stringify({ reason: r.reason, ...(r.status === 410 ? { timestamp: 1700000000000 } : {}) }) : "");
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
    this.origin = `https://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
