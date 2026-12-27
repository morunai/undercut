import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const PKG = resolve(import.meta.dir, "..");
export const BIN = join(PKG, "bin");
export const FIXTURES = join(import.meta.dir, "fixtures");
export const TOKEN = "test-token_0123456789abcdefABCDEF";

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** Recording mock daemon. Never prints tokens. */
export function mockDaemon(status = 204) {
  const requests: Recorded[] = [];
  let notify: (() => void) | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: url.pathname,
        headers: Object.fromEntries(req.headers.entries()),
        body: new Uint8Array(await req.arrayBuffer()),
      });
      notify?.();
      return new Response(null, { status });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    /** Wait until at least n requests arrived (statusline relay is async). */
    async waitFor(n: number, ms = 2000) {
      const deadline = Date.now() + ms;
      while (requests.length < n && Date.now() < deadline) {
        await new Promise<void>((r) => {
          notify = r;
          setTimeout(r, 20);
        });
      }
      return requests.length >= n;
    },
    stop: () => server.stop(true),
  };
}

/** TCP server that accepts connections and never answers (worst case: hung daemon). */
export async function blackhole(): Promise<{ url: string; stop: () => void }> {
  const sockets: Socket[] = [];
  const server: Server = createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

/** A server that is frozen and whose queue of connections is full: a new one is neither accepted nor refused. */
export async function fullQueue(): Promise<{ url: string; stop: () => void }> {
  const listen = `use IO::Socket::INET; $| = 1;
    my $s = IO::Socket::INET->new(LocalAddr => "127.0.0.1", Listen => 1) or die; print $s->sockport, "\\n"; sleep 60`;
  const server = Bun.spawn(["/usr/bin/perl", "-e", listen], { stdout: "pipe" });
  const port = Number(new TextDecoder().decode((await server.stdout.getReader().read()).value));
  const waiting: Socket[] = [];
  const stop = () => {
    for (const s of waiting) s.destroy();
    server.kill();
  };
  for (let i = 0; i < 50; i++) {
    const s = connect(port, "127.0.0.1");
    waiting.push(s);
    s.on("error", () => {});
    const connected = await Promise.race([
      new Promise<boolean>((r) => s.once("connect", () => r(true))),
      Bun.sleep(200).then(() => false),
    ]);
    if (!connected) return { url: `http://127.0.0.1:${port}`, stop };
  }
  stop();
  throw new Error("the queue never filled up");
}

/** Reads a request a little at a time, so that a large one always finds some room and is never done. */
export async function slowReader(): Promise<{ url: string; stop: () => void }> {
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
    s.pause();
    const timer = setInterval(() => s.read(), 120);
    s.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

/**
 * Minimal raw HTTP/1.1 server that never sends `100 Continue` (many simple servers don't).
 * Records the request head and body length; answers 204 once Content-Length bytes arrived.
 */
export async function rawDaemon(): Promise<{
  url: string;
  got: { head: string; bodyLength: number }[];
  stop: () => void;
}> {
  const got: { head: string; bodyLength: number }[] = [];
  const sockets: Socket[] = [];
  const server: Server = createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    let head: string | null = null;
    let need = 0;
    s.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (head === null) {
        const i = buf.indexOf("\r\n\r\n");
        if (i === -1) return;
        head = buf.subarray(0, i).toString("latin1");
        need = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0);
        buf = buf.subarray(i + 4);
      }
      if (buf.length >= need) {
        got.push({ head, bodyLength: buf.length });
        s.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    got,
    stop: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

/** A port with nothing listening (connection refused). */
export async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

export function tempHome(token: string | null = TOKEN): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ccx-hooks-test-"));
  if (token !== null) writeFileSync(join(dir, "token"), token, { mode: 0o600 });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface RunResult {
  code: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
  ms: number;
}

/** Run a command asynchronously (the mock daemon lives in this process, so never spawnSync). */
export async function run(
  cmd: string[],
  opts: { stdin?: Uint8Array | string; env?: Record<string, string | undefined> },
): Promise<RunResult> {
  const t0 = performance.now();
  const stdin = typeof opts.stdin === "string" ? new TextEncoder().encode(opts.stdin) : opts.stdin;
  const env = Object.fromEntries(Object.entries(opts.env ?? {}).filter(([, v]) => v !== undefined)) as Record<
    string,
    string
  >;
  const p = Bun.spawn(cmd, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).arrayBuffer(),
    new Response(p.stderr).arrayBuffer(),
    p.exited,
  ]);
  return { code, stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr), ms: performance.now() - t0 };
}

export const SHELLS = ["/bin/sh", "/bin/dash"].filter((s) => Bun.file(s).size > 0);

const RELAY = join(BIN, "ccx-relay");
/** The sh scripts alone, as they run where there is no perl. */
const ALONE = mkdtempSync(join(tmpdir(), "ccx-hooks-alone-"));
for (const name of ["ccx-hook", "ccx-statusline"]) copyFileSync(join(BIN, name), join(ALONE, name));
process.on("exit", () => rmSync(ALONE, { recursive: true, force: true }));

/** `ccx-relay` is for macOS; elsewhere the scripts do without it. */
export const RELAYS = process.platform === "darwin";

/** Every way `ccx-hook` / `ccx-statusline` is run: with sh and curl, through ccx-relay, and ccx-relay directly. */
export function runners(name: "ccx-hook" | "ccx-statusline"): { what: string; curl: boolean; argv: string[] }[] {
  const out = SHELLS.flatMap((sh) => [
    { what: `${name} under ${sh}, curl`, curl: true, argv: [sh, join(ALONE, name)] },
    { what: `${name} under ${sh}`, curl: !RELAYS, argv: [sh, join(BIN, name)] },
  ]);
  if (!RELAYS) return out;
  const direct = ["/usr/bin/perl", "-t", RELAY, ...(name === "ccx-statusline" ? ["--statusline"] : [])];
  return [...out, { what: "ccx-relay", curl: false, argv: direct }];
}

export const basePath = process.env.PATH ?? "/usr/bin:/bin";

/** Non-null assertion for tests that fails loudly instead of lying to the type checker. */
export function must<T>(v: T | null | undefined): T {
  if (v === undefined || v === null) throw new Error("expected a value");
  return v;
}
